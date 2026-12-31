import { expect, mock, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readOperation, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { listCheckpoints } from '../../../platform/db/checkpoint-record';
import type { ImpTransaction } from '../../../platform/db/with-imp-transaction';
import { createMemoryArtifactRepository } from '../../../test-utils/imp-ops/create-memory-artifact-repository';
import { createStoppingArtifactRepository } from '../../../test-utils/imp-ops/create-stopping-artifact-repository';
import { createStubRegistry } from '../../../test-utils/imp-ops/create-stub-registry';
import { createTestArtifactSets } from '../../../test-utils/imp-ops/create-test-artifact-sets';
import { createTestBackendSets } from '../../../test-utils/imp-ops/create-test-backend-sets';
import { seedOperationWithoutUndo } from '../../../test-utils/platform/seed-operation-without-undo';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifactInvariantBreaks } from '../../../test-utils/vm/read-artifact-invariant-breaks';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { readPartDigest } from '../../../test-utils/vm/read-part-digest';
import { seedMissingPartDigests } from '../../../test-utils/vm/seed-missing-part-digests';
import { FETCH_STAGE_PREFIX } from '../../../vm/storage/artifacts/constants';
import { removeStaleOperationHolders } from '../../../vm/storage/artifacts/remove-stale-operation-holders';
import { runPartHashes } from '../../../vm/storage/artifacts/run-part-hashes';
import type { RunPartHashes } from '../../../vm/storage/artifacts/run-part-hashes';
import { readLiveStorage } from '../../../vm/storage/read-live-storage';
import type { StorageBackend } from '../../../vm/storage/storage-backend';
import { settleMoveOperations } from '../settle-move-operations';
import { ArtifactConfigSchema } from './artifact-config-schema';
import { ARTIFACT_FETCH_KIND, ARTIFACT_PUBLISH_KIND } from './constants';

async function setupTest() {
  const memory = createMemoryArtifactRepository();
  const options = { repositories: { registry: memory.repository } };

  const source = await createTestArtifactSets(options);
  const target = await createTestArtifactSets(options);

  const signal = new AbortController().signal;

  const repositories = { registry: memory.repository };

  // Stops a host at its first transaction after the step reaches the state, as a kill that lands
  // there would. The stop never settles.
  const makeCut =
    (host: typeof source, kind: string, step: string, state: 'running' | 'succeeded') =>
    async <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> => {
      const [operation] = await readOperationsOfKind(host.db, kind);

      const hasReached =
        operation?.steps.some(
          (candidate) => candidate.name === step && candidate.state === state,
        ) ?? false;

      return hasReached ? host.stop() : host.db.transaction().execute(run);
    };

  // Rolls back the first transaction in which the files reach the key, and stops, as a kill between
  // the move and the commit would.
  const makeCutAfterMove =
    (host: typeof source, key: string) =>
    async <T>(run: (trx: ImpTransaction) => Promise<T>): Promise<T> => {
      const rollback = new Error('the process died before the commit');

      try {
        return await host.db.transaction().execute(async (trx) => {
          const result = await run(trx);

          if (host.readStoredKeys().includes(key)) {
            throw rollback;
          }

          return result;
        });
      } catch (error) {
        if (error !== rollback) {
          throw error;
        }

        return host.stop();
      }
    };

  const waitForStep = (
    host: typeof source,
    kind: string,
    step: string,
    state: 'running' | 'succeeded',
  ) =>
    waitFor(async () => {
      const [operation] = await readOperationsOfKind(host.db, kind);

      expect(
        operation?.steps.some((candidate) => candidate.name === step && candidate.state === state),
      ).toBe(true);
    });

  const readIndex = async (name: string) => {
    const index = await memory.repository.readIndex(name, signal);

    invariant(index, `the set ${name} was published`);

    return index;
  };

  return {
    memory,
    repositories,
    source,
    target,
    readIndex,
    signal,
    makeCut,
    makeCutAfterMove,
    waitForStep,
  };
}

test('it publishes a set that a second host fetches with the same IDs, digests, tags, holders and bytes', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk', 'base');
  const child = await ctx.source.createImage('imp-b', 'the child disk', 'derived', parent.id);

  const descriptor = await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: { 'example.note': 'two artifacts' },
  });

  const [sealedParent, sealedChild] = await ctx.source.artifacts.waitForSeals(
    [parent.id, child.id],
    new AbortController().signal,
  );

  const fetchedSet = await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  const fetched = fetchedSet.artifacts;

  const fetchedFacts = fetched.map((artifact) => ({
    id: artifact.id,
    kind: artifact.kind,
    digest: artifact.digest,
    parentId: artifact.parentId,
    parts: artifact.parts,
    state: artifact.state,
  }));

  expect({
    descriptor: { name: descriptor.name, artifacts: descriptor.artifacts },
    fetched: fetchedFacts,
  }).toStrictEqual({
    descriptor: {
      name: 'set-1',
      artifacts: [
        { id: parent.id, digest: sealedParent?.digest ?? 'unsealed' },
        { id: child.id, digest: sealedChild?.digest ?? 'unsealed' },
      ],
    },
    fetched: [
      {
        id: parent.id,
        kind: 'image',
        digest: sealedParent?.digest ?? 'unsealed',
        parentId: null,
        parts: ['disk'],
        state: 'ready',
      },
      {
        id: child.id,
        kind: 'image',
        digest: sealedChild?.digest ?? 'unsealed',
        parentId: parent.id,
        parts: ['disk'],
        state: 'ready',
      },
    ],
  });

  const tags = await ctx.target.db
    .selectFrom('artifact_tags')
    .select(['scope', 'name', 'artifact_id'])
    .orderBy('name')
    .execute();

  expect({
    tags,
    parentHolders: await readArtifactHolders(ctx.target.db, parent.id),
    childHolders: await readArtifactHolders(ctx.target.db, child.id),
    parentBytes: ctx.target.readStoredFile(parent.id, 'disk.ext4'),
    childBytes: ctx.target.readStoredFile(child.id, 'disk.ext4'),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({
    tags: [
      { scope: 'images', name: 'base', artifact_id: parent.id },
      { scope: 'images', name: 'derived', artifact_id: child.id },
    ],
    parentHolders: [`artifact:${child.id}`, 'pin:fetched'],
    childHolders: ['pin:fetched'],
    parentBytes: 'the parent disk',
    childBytes: 'the child disk',
    keys: [child.id, parent.id].toSorted(),
  });
});

test('it writes the index with the caller annotations and the id, kind and tags of each artifact', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: { 'example.note': 'one artifact' },
  });

  const index = await ctx.readIndex('set-1');

  expect({ annotations: index.annotations, manifests: index.manifests }).toStrictEqual({
    annotations: { 'example.note': 'one artifact' },
    manifests: [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        size: expect.any(Number),
        artifactType: 'application/vnd.impz.image.v1',
        annotations: {
          'dev.impz.artifact.id': image.id,
          'dev.impz.artifact.kind': 'image',
          'dev.impz.artifact.tags': '[{"name":"base","scope":"images"}]',
        },
      },
    ],
  });
});

test('it publishes the manifest bytes that the seal hashed, with a config that names the parent digest', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk');
  const child = await ctx.source.createImage('imp-b', 'the child disk', undefined, parent.id);

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: {},
  });

  const [sealedParent, sealedChild] = await ctx.source.artifacts.waitForSeals(
    [parent.id, child.id],
    new AbortController().signal,
  );

  const index = await ctx.readIndex('set-1');

  const [, childEntry] = index.manifests;

  invariant(childEntry, 'the set names the child');

  const manifestText = ctx.memory.readBlobText(childEntry.digest);

  const manifestSha = new Bun.CryptoHasher('sha256').update(manifestText).digest('hex');

  const manifest = z
    .object({ config: z.object({ digest: z.string() }) })
    .parse(JSON.parse(manifestText));

  const config = ArtifactConfigSchema.parse(
    JSON.parse(ctx.memory.readBlobText(manifest.config.digest)),
  );

  expect({
    manifestSha: `sha256:${manifestSha}`,
    rowDigest: sealedChild?.digest ?? 'unsealed',
    configParentDigest: config.parentDigest,
    parentRowDigest: sealedParent?.digest ?? 'unsealed',
  }).toStrictEqual({
    manifestSha: sealedChild?.digest ?? 'unsealed',
    rowDigest: sealedChild?.digest ?? 'unsealed',
    configParentDigest: sealedParent?.digest ?? 'unsealed',
    parentRowDigest: sealedParent?.digest ?? 'unsealed',
  });
});

test('it uploads only the blobs that the repository lacks when a second set shares a part', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const request = {
    repository: 'registry' as const,
    artifactIds: [image.id],
    holder: 'pin:test' as const,
    annotations: {},
  };

  await ctx.source.sets.publishSet({ ...request, name: 'set-1' });

  const putsAfterFirst = ctx.memory.readPuts().length;

  await ctx.source.sets.publishSet({ ...request, name: 'set-2' });

  expect({ first: putsAfterFirst, second: ctx.memory.readPuts().length }).toStrictEqual({
    first: 3,
    second: 3,
  });
});

test('it drops the operation holders of a publish and of a fetch when each ends', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
  });

  expect({
    source: await readArtifactHolders(ctx.source.db, image.id),
    target: await readArtifactHolders(ctx.target.db, image.id),
  }).toStrictEqual({ source: ['pin:test'], target: ['pin:fetched'] });
});

test('it adds the holder to an artifact that exists here with the same digest and stages nothing', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetchedSet = await ctx.source.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'imp:imp-z',
    tags: 'drop',
  });

  const fetched = fetchedSet.artifacts;

  expect({
    ids: fetched.map((artifact) => artifact.id),
    holders: await readArtifactHolders(ctx.source.db, image.id),
    keys: ctx.source.readStoredKeys(),
  }).toStrictEqual({
    ids: [image.id],
    holders: ['imp:imp-z', 'pin:test'],
    keys: [image.id],
  });
});

test('it fills the part digests of an artifact that exists here with the same digest and none stored', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const sealed = await readPartDigest(ctx.source.db, image.id, 'disk');

  await seedMissingPartDigests(ctx.source.db);

  await ctx.source.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'imp:imp-z',
    tags: 'drop',
  });

  await expect(readPartDigest(ctx.source.db, image.id, 'disk')).resolves.toBe(sealed);
});

test('it refuses a fetch of a blob whose bytes do not match its digest and leaves no row', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const [sealed] = await ctx.source.artifacts.waitForSeals(
    [image.id],
    new AbortController().signal,
  );

  invariant(sealed, 'the image sealed');

  const index = await ctx.readIndex('set-1');

  const [entry] = index.manifests;

  invariant(entry, 'the set names the image');

  const manifestText = ctx.memory.readBlobText(entry.digest);
  const layerSchema = z.object({ digest: z.string() });
  const manifest = z.object({ layers: z.array(layerSchema) }).parse(JSON.parse(manifestText));
  const [layer] = manifest.layers;

  invariant(layer, 'the manifest has a part');

  ctx.memory.corruptBlob(layer.digest);

  const fetching = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow(`${layer.digest} does not match its digest`);

  expect({
    rows: await readArtifacts(ctx.target.db),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({ rows: [], keys: [] });
});

test('it refuses a fetch of a set whose artifact names a parent that is neither in the set nor stored here', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk');
  const child = await ctx.source.createImage('imp-b', 'the child disk', undefined, parent.id);

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: {},
  });

  const index = await ctx.readIndex('set-1');

  await ctx.memory.repository.putIndex(
    'set-1',
    {
      ...index,
      manifests: index.manifests.filter(
        (entry) => entry.annotations['dev.impz.artifact.id'] === child.id,
      ),
    },
    ctx.signal,
    'set:test',
  );

  const fetching = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow('which the set and this host lack');

  expect({
    rows: await readArtifacts(ctx.target.db),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({ rows: [], keys: [] });
});

test('it accepts a parent that is stored here and not in the set', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk');
  const child = await ctx.source.createImage('imp-b', 'the child disk', undefined, parent.id);

  await ctx.source.sets.publishSet({
    name: 'set-parent',
    repository: 'registry',
    artifactIds: [parent.id],
    holder: 'pin:test',
    annotations: {},
  });

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: {},
  });

  const index = await ctx.readIndex('set-1');

  await ctx.memory.repository.putIndex(
    'set-1',
    {
      ...index,
      manifests: index.manifests.filter(
        (entry) => entry.annotations['dev.impz.artifact.id'] === child.id,
      ),
    },
    ctx.signal,
    'set:test',
  );

  await ctx.target.sets.fetchSet({
    name: 'set-parent',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
  });

  const fetchedSet = await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
  });

  const fetched = fetchedSet.artifacts;

  expect(fetched.map((artifact) => artifact.parentId)).toStrictEqual([parent.id]);
});

test('it returns the annotations of the index that it fetched', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: { 'example.note': 'one artifact' },
  });

  const fetched = await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  expect(fetched.annotations).toStrictEqual({ 'example.note': 'one artifact' });
});

test('it refuses a set whose layers declare more than the byte limit, and stages no file', async () => {
  const ctx = await setupTest();

  const memory = { sizeBytes: 4 * 1024 * 1024, extents: [] };

  const sleep = await ctx.source.createSleep('imp-a', { vmstate: 'state', mem: memory });

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [sleep.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetching = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
    maxBytes: 1024 * 1024,
  });

  await expect(fetching).rejects.toMatchObject({ code: 'SET_INVALID' });

  expect(ctx.target.readStoredKeys()).toStrictEqual([]);
});

test('it fetches a set whose layers fit the byte limit and its document allowance', async () => {
  const ctx = await setupTest();
  const sleep = await ctx.source.createSleep('imp-a', { vmstate: 'state', mem: 'memory' });

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [sleep.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetched = await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
    maxBytes: 0,
  });

  expect(fetched.artifacts.map((artifact) => artifact.id)).toStrictEqual([sleep.id]);
});

test('it refuses a fetch of an ID that exists here with another digest and leaves that row alone', async () => {
  const ctx = await setupTest();
  const published = await ctx.source.createImage('imp-a', 'the published disk');
  const local = await ctx.target.createImage('imp-b', 'a different disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [published.id],
    holder: 'pin:test',
    annotations: {},
  });

  const index = await ctx.readIndex('set-1');

  const [entry] = index.manifests;

  invariant(entry, 'the set names the artifact');

  await ctx.memory.repository.putIndex(
    'set-1',
    {
      ...index,
      manifests: [
        {
          ...entry,
          annotations: { ...entry.annotations, 'dev.impz.artifact.id': local.id },
        },
      ],
    },
    ctx.signal,
    'set:test',
  );

  const fetching = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow(`artifact ${local.id} exists here with digest`);

  const rows = await readArtifacts(ctx.target.db);

  expect({
    ids: rows.map((artifact) => artifact.id),
    holders: await readArtifactHolders(ctx.target.db, local.id),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({ ids: [local.id], holders: ['pin:test'], keys: [local.id] });
});

test('it refuses a fetch whose tag names another artifact here, and leaves no row and no files', async () => {
  const ctx = await setupTest();

  await ctx.source.seed.impDisk('imp-a', 'the published disk');
  await ctx.target.seed.impDisk('imp-a', 'a local disk');

  const publishedResult = await ctx.source.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

  const localResult = await ctx.target.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: { imp: 'imp-a' }, name: 'before-upgrade' },
  });

  const published = ctx.source.requireCreated(publishedResult);
  const local = ctx.target.requireCreated(localResult);

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [published.id],
    holder: 'pin:test',
    annotations: {},
  });

  const fetching = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow('ARTIFACT_TAG_TAKEN');

  const rows = await readArtifacts(ctx.target.db);

  expect({
    ids: rows.map((artifact) => artifact.id),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({ ids: [local.id], keys: [local.id] });
});

test('it fetches the artifacts without their tags when the request drops them', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  await ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'drop',
  });

  const tags = await ctx.target.db.selectFrom('artifact_tags').selectAll().execute();

  expect(tags).toStrictEqual([]);
});

test('it refuses a fetch of a set that no one published', async () => {
  const ctx = await setupTest();

  const fetching = ctx.target.sets.fetchSet({
    name: 'nothing',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetching).rejects.toThrow('no set named nothing');
});

test('it refuses a publish of an artifact that does not exist', async () => {
  const ctx = await setupTest();

  const publishing = ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: ['im-missing'],
    holder: 'pin:test',
    annotations: {},
  });

  await expect(publishing).rejects.toThrow('artifact im-missing is missing');
});

test.each([
  ['an upload', 'putBlob'],
  ['the index write', 'putIndex'],
] as const)(
  'it finishes a publish that a restart cut during %s, and drops its holders',
  async (_name, method) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

    const cut = ctx.source.createHost({
      repositories: {
        registry: createStoppingArtifactRepository(ctx.memory.repository, method, ctx.source.stop),
      },
    });

    ignoreRejection(
      cut.sets.publishSet({
        name: 'set-1',
        repository: 'registry',
        artifactIds: [image.id],
        holder: 'pin:test',
        annotations: {},
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await waitFor(async () => {
      const [operation] = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

      const expectedStep = method === 'putBlob' ? 'upload' : 'index';

      expect(operation?.currentStep).toBe(expectedStep);
    });

    const restarted = ctx.source.createHost({ repositories: { registry: ctx.memory.repository } });

    await restarted.runner.recover();

    const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

    expect({
      states: operations.map((operation) => operation.state),
      hasIndex: (await ctx.memory.repository.readIndex('set-1', ctx.signal)) !== undefined,
      holders: await readArtifactHolders(ctx.source.db, image.id),
      bytes: ctx.source.readStoredFile(image.id, 'disk.ext4'),
      breaks: await readArtifactInvariantBreaks(ctx.source),
    }).toStrictEqual({
      states: ['succeeded'],
      hasIndex: true,
      holders: ['pin:test'],
      bytes: 'a disk',
      breaks: [],
    });
  },
);

test('it finishes a fetch that a restart cut while it streamed a blob, with no staged file left', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: {
      registry: createStoppingArtifactRepository(
        ctx.memory.repository,
        'openBlob',
        ctx.target.stop,
        2,
      ),
    },
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys().some((key) => key.startsWith('fetch-'))).toBe(true);
  });

  const restarted = ctx.target.createHost({ repositories: { registry: ctx.memory.repository } });

  await restarted.runner.recover();

  const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  expect({
    states: operations.map((operation) => operation.state),
    keys: ctx.target.readStoredKeys(),
    holders: await readArtifactHolders(ctx.target.db, image.id),
    bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
    breaks: await readArtifactInvariantBreaks(ctx.target),
  }).toStrictEqual({
    states: ['succeeded'],
    keys: [image.id],
    holders: ['pin:fetched'],
    bytes: 'a disk',
    breaks: [],
  });
});

test.each([
  ['an index read', { command: 'index-get' }],
  ['a part that streams', { command: 'blob-get', mediaType: 'application/vnd.impz.part.' }],
] as const)(
  'it ends the oci-fetch process of a fetch that stalls on %s when the operation is cancelled, and leaves no staging, row or holder',
  async (_name, stall) => {
    const registry = createStubRegistry();

    const source = await createTestArtifactSets({
      repositories: { registry: registry.createRepository() },
    });

    const target = await createTestArtifactSets({
      repositories: { registry: registry.createRepository(stall) },
    });

    const image = await source.createImage('imp-a', 'a disk');

    await source.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'pin:test',
      annotations: {},
    });

    const fetching = Promise.allSettled([
      target.sets.fetchSet({
        name: 'set-1',
        repository: { kind: 'registry' },
        holder: 'pin:fetched',
        tags: 'keep',
      }),
    ]);

    await waitFor(() => {
      expect(registry.probeStalled()).toBe(true);
    });

    const pid = registry.readPid();

    const [operation] = await readOperationsOfKind(target.db, ARTIFACT_FETCH_KIND);

    invariant(operation, 'the fetch started its operation');

    await target.runner.cancel(operation.id);

    const [outcome] = await fetching;

    await waitFor(() => {
      expect(() => process.kill(pid, 0)).toThrow();
    });

    const ended = await readOperation(target.db, operation.id);

    expect({
      outcome: outcome.status,
      state: ended?.state,
      rows: await readArtifacts(target.db),
      keys: target.readStoredKeys(),
      holders: await readArtifactHolders(target.db, image.id),
    }).toStrictEqual({
      outcome: 'rejected',
      state: 'cancelled',
      rows: [],
      keys: [],
      holders: [],
    });
  },
);

test('it undoes a fetch that a restart cut while it streamed when the set is gone, leaving no staged file and no row', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: {
      registry: createStoppingArtifactRepository(
        ctx.memory.repository,
        'openBlob',
        ctx.target.stop,
        2,
      ),
    },
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys().some((key) => key.startsWith('fetch-'))).toBe(true);
  });

  const emptied = createMemoryArtifactRepository();
  const restarted = ctx.target.createHost({ repositories: { registry: emptied.repository } });

  await restarted.runner.recover();

  const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  expect({
    states: operations.map((operation) => operation.state),
    rows: await readArtifacts(ctx.target.db),
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({ states: ['failed'], rows: [], keys: [] });
});

test('it undoes a fetch that a restart cut when the restarted host has no registry repository', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const stopped = createStoppingArtifactRepository(
    ctx.memory.repository,
    'openBlob',
    ctx.target.stop,
    2,
  );

  const cut = ctx.target.createHost({ repositories: { registry: stopped } });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys().some((key) => key.startsWith('fetch-'))).toBe(true);
  });

  await ctx.target.createHost({ repositories: {} }).runner.recover();

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  expect({
    state: operation?.state,
    error: operation?.error?.message,
    keys: ctx.target.readStoredKeys(),
  }).toStrictEqual({
    state: 'failed',
    error: 'impd has no registry repository',
    keys: [],
  });
});

test.each([
  ['hold', 'succeeded'],
  ['index', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it finishes a publish that a restart cut when its %s step was %s, and drops its holders',
  async (step, state) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

    const cut = ctx.source.createHost({
      repositories: ctx.repositories,
      withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, step, state),
    });

    ignoreRejection(
      cut.sets.publishSet({
        name: 'set-1',
        repository: 'registry',
        artifactIds: [image.id],
        holder: 'pin:test',
        annotations: {},
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, step, state);
    await ctx.source.createHost({ repositories: ctx.repositories }).runner.recover();

    const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

    expect({
      states: operations.map((operation) => operation.state),
      hasIndex:
        (await ctx.memory.repository.readIndex('set-1', new AbortController().signal)) !==
        undefined,
      holders: await readArtifactHolders(ctx.source.db, image.id),
      bytes: ctx.source.readStoredFile(image.id, 'disk.ext4'),
      breaks: await readArtifactInvariantBreaks(ctx.source),
    }).toStrictEqual({
      states: ['succeeded'],
      hasIndex: true,
      holders: ['pin:test'],
      bytes: 'a disk',
      breaks: [],
    });
  },
);

test('it finishes a publish that a restart cut while it waited for a seal, and drops its holders', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  // no seal pass ever runs on this host, so the publish waits in its seal step
  const cut = ctx.source.createHost({ repositories: ctx.repositories, triggerSeal: () => {} });

  ignoreRejection(
    cut.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'pin:test',
      annotations: {},
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, 'seal', 'running');
  await ctx.source.createHost({ repositories: ctx.repositories }).runner.recover();

  const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  expect({
    states: operations.map((operation) => operation.state),
    holders: await readArtifactHolders(ctx.source.db, image.id),
  }).toStrictEqual({ states: ['succeeded'], holders: ['pin:test'] });
});

test.each([
  ['commit', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it finishes a fetch that a restart cut when its %s step was %s, with no staged file and no operation holder',
  async (step, state) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

    await ctx.source.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'pin:test',
      annotations: {},
    });

    const cut = ctx.target.createHost({
      repositories: ctx.repositories,
      withTransaction: ctx.makeCut(ctx.target, ARTIFACT_FETCH_KIND, step, state),
    });

    ignoreRejection(
      cut.sets.fetchSet({
        name: 'set-1',
        repository: { kind: 'registry' },
        holder: 'pin:fetched',
        tags: 'keep',
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(ctx.target, ARTIFACT_FETCH_KIND, step, state);
    await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

    const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

    expect({
      states: operations.map((operation) => operation.state),
      keys: ctx.target.readStoredKeys(),
      holders: await readArtifactHolders(ctx.target.db, image.id),
      bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
      breaks: await readArtifactInvariantBreaks(ctx.target),
    }).toStrictEqual({
      states: ['succeeded'],
      keys: [image.id],
      holders: ['pin:fetched'],
      bytes: 'a disk',
      breaks: [],
    });
  },
);

test('it commits a fetch that a restart cut after the move of its files and before its transaction ended, with one row and one set of files', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCutAfterMove(ctx.target, image.id),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys()).toContain(image.id);
  });

  const rowsAtCut = await readArtifacts(ctx.target.db);

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);
  const rows = await readArtifacts(ctx.target.db);

  expect({
    rowsAtCut: rowsAtCut.map((row) => row.id),
    states: operations.map((candidate) => candidate.state),
    ids: rows.map((row) => row.id),
    keys: ctx.target.readStoredKeys(),
    holders: await readArtifactHolders(ctx.target.db, image.id),
    bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
    breaks: await readArtifactInvariantBreaks(ctx.target),
  }).toStrictEqual({
    rowsAtCut: [],
    states: ['succeeded'],
    ids: [image.id],
    keys: [image.id],
    holders: ['pin:fetched'],
    bytes: 'a disk',
    breaks: [],
  });
});

test('it removes every renamed file if a cut fetch cannot commit after restart', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk', 'base');
  const child = await ctx.source.createImage('imp-b', 'the child disk', 'derived', parent.id);

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCutAfterMove(ctx.target, child.id),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'set:move-receive/ticket-a',
      tags: 'keep',
    }),
    'the recovered operation settles the cut commit',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys()).toContain(child.id);
  });

  const live = await readLiveStorage(ctx.target.db);
  const own = await ctx.target.createImage('imp-local', 'the local disk', 'base');

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);
  const rows = await readArtifacts(ctx.target.db);

  expect({
    keysAtCut: [...live.artifactKeys],
    states: operations.map((operation) => operation.state),
    ids: rows.map((row) => row.id),
    keys: ctx.target.readStoredKeys(),
    bytes: ctx.target.readStoredFile(own.id, 'disk.ext4'),
    breaks: await readArtifactInvariantBreaks(ctx.target),
  }).toStrictEqual({
    keysAtCut: expect.arrayContaining([parent.id, child.id]),
    states: ['failed'],
    ids: [own.id],
    keys: [own.id],
    bytes: 'the local disk',
    breaks: [],
  });
});

test('it undoes a cut fetch while a storage sweep that it waits for reads the database', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the fetched disk', 'base');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCutAfterMove(ctx.target, image.id),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the recovered operation settles the cut commit',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys()).toContain(image.id);
  });

  const own = await ctx.target.createImage('imp-local', 'the local disk', 'base');

  const restarted = ctx.target.createHost({
    repositories: ctx.repositories,
    storage: {
      ...ctx.target.storage,
      renameArtifact: async (from, to) => {
        await readLiveStorage(ctx.target.db);

        await ctx.target.storage.renameArtifact(from, to);
      },
    },
  });

  await restarted.runner.recover();

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  expect({ state: operation?.state, keys: ctx.target.readStoredKeys() }).toStrictEqual({
    state: 'failed',
    keys: [own.id],
  });
});

test('it preserves untracked files at a fetched ID when a separate stage exists', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the sender disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  await ctx.target.storage.writeArtifactTree(image.id, (directory) =>
    writeFile(join(directory, 'disk.ext4'), 'the untracked disk'),
  );

  const fetched = ctx.target.sets.fetchSet({
    name: 'set-1',
    repository: { kind: 'registry' },
    holder: 'pin:fetched',
    tags: 'keep',
  });

  await expect(fetched).rejects.toThrow(`Files already exist at ${image.id}.`);

  expect({
    keys: ctx.target.readStoredKeys(),
    bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
    rows: await readArtifacts(ctx.target.db),
  }).toStrictEqual({
    keys: [image.id],
    bytes: 'the untracked disk',
    rows: [],
  });
});

test('it keeps a replacement file when interrupted publication undo runs again', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the fetched disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  let hasCutUndo = false;

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    storage: {
      ...ctx.target.storage,
      readArtifactKeys: (prefix) =>
        hasCutUndo
          ? Promise.reject(new Error('the interrupted host cannot retry undo'))
          : ctx.target.storage.readArtifactKeys(prefix),
      renameArtifact: async (from, to) => {
        await ctx.target.storage.renameArtifact(from, to);

        hasCutUndo = from === image.id;
        throw new Error('cut after the rename');
      },
      removeArtifact: async (key) => {
        await ctx.target.storage.removeArtifact(key);

        hasCutUndo = true;
        throw new Error('cut after the removal');
      },
    },
  });

  await expect(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
  ).rejects.toThrow();

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  invariant(operation);

  const commit = operation.steps.find((step) => step.name === 'commit');

  expect({ state: commit?.state, undoneAt: commit?.undoneAt }).toStrictEqual({
    state: 'failed',
    undoneAt: null,
  });

  await ctx.target.storage.writeArtifactTree(image.id, (directory) =>
    writeFile(join(directory, 'disk.ext4'), 'a replacement disk'),
  );

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const recovered = await readOperation(ctx.target.db, operation.id);

  expect(ctx.target.readStoredKeys()).toStrictEqual([image.id]);
  expect(ctx.target.readStoredFile(image.id, 'disk.ext4')).toBe('a replacement disk');
  expect(recovered?.state).toBe('failed');
});

test.each([
  { marker: 'null', hasRecord: true, name: 'a recorded null effect' },
  { marker: null, hasRecord: false, name: 'no recorded effect' },
] as const)('it keeps unknown files after old undo with $name', async (row) => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk');
  const child = await ctx.source.createImage('imp-b', 'the child disk', undefined, parent.id);

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'pin:test',
    annotations: {},
  });

  const renameArtifact = mock<StorageBackend['renameArtifact']>(() =>
    Promise.reject(new Error('the old host could not undo the rename')),
  );

  renameArtifact.mockImplementationOnce(async (from, to) => {
    await ctx.target.storage.renameArtifact(from, to);

    throw new Error('the commit failed after moving its first file');
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    storage: {
      ...ctx.target.storage,
      renameArtifact,
      removeArtifact: () => Promise.reject(new Error('the old host could not remove the file')),
    },
  });

  await expect(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
  ).rejects.toThrow();

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  invariant(operation);

  expect(operation.steps.find((step) => step.name === 'commit')?.state).toBe('failed');

  await seedOperationWithoutUndo(ctx.target.db, operation.id, 'commit', row.marker);

  const legacy = await readOperation(ctx.target.db, operation.id);

  const commit = legacy?.steps.find((step) => step.name === 'commit');

  expect({
    hasUndoRecord: commit?.hasUndoRecord,
    undoRecord: commit?.undoRecord,
  }).toStrictEqual({ hasUndoRecord: row.hasRecord, undoRecord: null });

  const [stage] = await ctx.target.storage.readArtifactKeys(
    `${FETCH_STAGE_PREFIX}${operation.id}-`,
  );

  invariant(stage !== undefined && stage !== '');

  await ctx.target.storage.removeArtifact(stage);

  await ctx.target.storage.writeArtifactTree(child.id, (directory) =>
    writeFile(join(directory, 'disk.ext4'), 'an unrelated disk'),
  );

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const recovered = await readOperation(ctx.target.db, operation.id);
  const live = await readLiveStorage(ctx.target.db);

  const sweep = await ctx.target.storage.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: false,
  });

  const keys = [parent.id, child.id].toSorted();

  expect(ctx.target.readStoredKeys()).toStrictEqual(keys);

  expect({
    state: recovered?.state,
    parent: ctx.target.readStoredFile(parent.id, 'disk.ext4'),
    bytes: ctx.target.readStoredFile(child.id, 'disk.ext4'),
    rows: await readArtifacts(ctx.target.db),
    dropped: sweep.dropped,
    reported: sweep.kept.map((entry) => entry.id).toSorted(),
  }).toStrictEqual({
    state: 'failed',
    parent: 'the parent disk',
    bytes: 'an unrelated disk',
    rows: [],
    dropped: [],
    reported: keys,
  });
});

test('it leaves a legacy interrupted rename unclaimed when the stage and undo record are absent', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the remote disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCutAfterMove(ctx.target, image.id),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the restarted host settles the fetch',
  );

  await waitFor(() => {
    expect(ctx.target.readStoredKeys()).toContain(image.id);
  });

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  invariant(operation);

  await seedOperationWithoutUndo(ctx.target.db, operation.id, 'commit', null);

  await ctx.target.storage.removeArtifact(image.id);

  await ctx.target.storage.writeArtifactTree(image.id, (directory) =>
    writeFile(join(directory, 'disk.ext4'), 'a local disk'),
  );

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const recovered = await readOperation(ctx.target.db, operation.id);

  expect({
    state: recovered?.state,
    bytes: ctx.target.readStoredFile(image.id, 'disk.ext4'),
    rows: await readArtifacts(ctx.target.db),
  }).toStrictEqual({ state: 'failed', bytes: 'a local disk', rows: [] });
});

test('it resumes a legacy running commit whose private stage still exists', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'the remote disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCut(ctx.target, ARTIFACT_FETCH_KIND, 'commit', 'running'),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'pin:fetched',
      tags: 'keep',
    }),
    'the restarted host settles the fetch',
  );

  await ctx.waitForStep(ctx.target, ARTIFACT_FETCH_KIND, 'commit', 'running');

  const [operation] = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  invariant(operation);

  expect(operation.steps.find((step) => step.name === 'commit')?.hasUndoRecord).toBe(false);

  await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

  const recovered = await readOperation(ctx.target.db, operation.id);
  const holders = await readArtifactHolders(ctx.target.db, image.id);

  expect(ctx.target.readStoredKeys()).toStrictEqual([image.id]);
  expect(ctx.target.readStoredFile(image.id, 'disk.ext4')).toBe('the remote disk');
  expect(recovered?.state).toBe('succeeded');
  expect(holders).toStrictEqual(['pin:fetched']);
});

test('it leaves no file or hold when a cut fetch of a move is cancelled', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const cut = ctx.target.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCut(ctx.target, ARTIFACT_FETCH_KIND, 'stage', 'succeeded'),
  });

  ignoreRejection(
    cut.sets.fetchSet({
      name: 'set-1',
      repository: { kind: 'registry' },
      holder: 'set:move-receive/ticket-a',
      tags: 'drop',
    }),
    'the receive undo settles the cut fetch',
  );

  await ctx.waitForStep(ctx.target, ARTIFACT_FETCH_KIND, 'stage', 'succeeded');

  const restarted = ctx.target.createHost({ repositories: ctx.repositories });

  await settleMoveOperations(
    { db: ctx.target.db, findRunner: () => restarted.runner },
    'set:move-receive/ticket-a',
    [ARTIFACT_FETCH_KIND],
    { cancels: true },
  );

  const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);

  expect({
    states: operations.map((operation) => operation.state),
    keys: ctx.target.readStoredKeys(),
    holds: await readArtifactHolders(ctx.target.db, image.id),
  }).toStrictEqual({ states: ['cancelled'], keys: [], holds: [] });
});

test('it holds every artifact of a published set, parents included, under the caller holder after the publish ends', async () => {
  const ctx = await setupTest();
  const parent = await ctx.source.createImage('imp-a', 'the parent disk');
  const child = await ctx.source.createImage('imp-b', 'the child disk', undefined, parent.id);

  await ctx.source.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [child.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  expect({
    parent: await readArtifactHolders(ctx.source.db, parent.id),
    child: await readArtifactHolders(ctx.source.db, child.id),
  }).toStrictEqual({
    parent: [`artifact:${child.id}`, 'pin:test', 'set:move/t1'],
    child: ['pin:test', 'set:move/t1'],
  });
});

test('it keeps a published artifact for its set holder until the caller drops it', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  await ctx.source.artifacts.releaseArtifact(image.id, { holder: 'pin:test' });
  await ctx.source.retention.reconcile(ctx.source.reconcilerContext);

  const keptRows = await readArtifacts(ctx.source.db);

  await ctx.source.artifacts.releaseArtifact(image.id, { holder: 'set:move/t1' });
  await ctx.source.retention.reconcile(ctx.source.reconcilerContext);

  const afterRows = await readArtifacts(ctx.source.db);

  expect({
    kept: keptRows.map((artifact) => artifact.id),
    after: afterRows.map((artifact) => artifact.id),
    keys: ctx.source.readStoredKeys(),
  }).toStrictEqual({ kept: [image.id], after: [], keys: [] });
});

test('it leaves a set holder in place when impd starts', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  await ctx.source.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  await removeStaleOperationHolders(ctx.source.db);

  const holders = await readArtifactHolders(ctx.source.db, image.id);

  expect(holders).toStrictEqual(['pin:test', 'set:move/t1']);
});

test('it keeps the set holder on every artifact of a publish that fails before the index is written, beside an earlier publish under the same holder', async () => {
  const ctx = await setupTest();
  const first = await ctx.source.createImage('imp-a', 'the first disk');
  const second = await ctx.source.createImage('imp-b', 'the second disk');

  await ctx.source.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [first.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  const refusing = ctx.source.createHost({
    repositories: {
      registry: {
        ...ctx.memory.repository,
        putIndex: () => Promise.reject(new Error('the registry refused the index')),
      },
    },
  });

  const publishing = refusing.sets.publishSet({
    name: 'move/t2',
    repository: 'registry',
    artifactIds: [first.id, second.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  await expect(publishing).rejects.toThrow('the registry refused the index');

  expect({
    first: await readArtifactHolders(ctx.source.db, first.id),
    second: await readArtifactHolders(ctx.source.db, second.id),
    hasIndex: (await ctx.memory.repository.readIndex('move/t2', ctx.signal)) !== undefined,
  }).toStrictEqual({
    first: ['pin:test', 'set:move/t1'],
    second: ['pin:test', 'set:move/t1'],
    hasIndex: false,
  });
});

test('it keeps one holder that two publishes share, whichever fails, until the caller drops it once from each artifact', async () => {
  const ctx = await setupTest();
  const shared = await ctx.source.createImage('imp-a', 'the shared disk');
  const other = await ctx.source.createImage('imp-b', 'the other disk');

  const atIndex = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  const pausing = ctx.source.createHost({
    repositories: {
      registry: {
        ...ctx.memory.repository,
        putIndex: async () => {
          atIndex.resolve();

          await resume.promise;

          throw new Error('the registry refused the index');
        },
      },
    },
  });

  const first = pausing.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [shared.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  await atIndex.promise;

  await ctx.source.sets.publishSet({
    name: 'move/t2',
    repository: 'registry',
    artifactIds: [shared.id, other.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  resume.resolve();

  const [firstOutcome] = await Promise.allSettled([first]);

  const holders = {
    shared: await readArtifactHolders(ctx.source.db, shared.id),
    other: await readArtifactHolders(ctx.source.db, other.id),
  };

  for (const artifact of [shared, other]) {
    await ctx.source.artifacts.releaseArtifact(artifact.id, { holder: 'pin:test' });
  }

  await ctx.source.retention.reconcile(ctx.source.reconcilerContext);

  const keptRows = await readArtifacts(ctx.source.db);

  for (const artifact of [shared, other]) {
    await ctx.source.artifacts.releaseArtifact(artifact.id, { holder: 'set:move/t1' });
  }

  await ctx.source.retention.reconcile(ctx.source.reconcilerContext);

  const afterRows = await readArtifacts(ctx.source.db);

  expect({
    first: firstOutcome.status,
    hasFirstIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
    hasSecondIndex: (await ctx.memory.repository.readIndex('move/t2', ctx.signal)) !== undefined,
    holders,
    kept: keptRows.map((artifact) => artifact.id).toSorted(),
    after: afterRows.map((artifact) => artifact.id),
  }).toStrictEqual({
    first: 'rejected',
    hasFirstIndex: false,
    hasSecondIndex: true,
    holders: { shared: ['pin:test', 'set:move/t1'], other: ['pin:test', 'set:move/t1'] },
    kept: [shared.id, other.id].toSorted(),
    after: [],
  });
});

test('it keeps the set holder of a publish whose registry stored the index and then rejected the write', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const losing = ctx.source.createHost({
    repositories: {
      registry: {
        ...ctx.memory.repository,
        putIndex: async (name, index, signal, holder) => {
          await ctx.memory.repository.putIndex(name, index, signal, holder);

          throw new Error('response lost after commit');
        },
      },
    },
  });

  await losing.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  expect({
    holders: await readArtifactHolders(ctx.source.db, image.id),
    hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
  }).toStrictEqual({ holders: ['pin:test', 'set:move/t1'], hasIndex: true });
});

test('it ends a publish whose registry stored the index and then failed the read-back too as failed, with the index and the set holder', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const losing = ctx.source.createHost({
    repositories: {
      registry: {
        ...ctx.memory.repository,
        putIndex: async (name, index, signal, holder) => {
          await ctx.memory.repository.putIndex(name, index, signal, holder);

          throw new Error('response lost after commit');
        },
        readIndex: () => Promise.reject(new Error('the registry is unreachable')),
      },
    },
  });

  const publishing = losing.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  const [outcome] = await Promise.allSettled([publishing]);
  const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  expect({
    outcome: outcome.status,
    states: operations.map((operation) => operation.state),
    holders: await readArtifactHolders(ctx.source.db, image.id),
    hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
  }).toStrictEqual({
    outcome: 'rejected',
    states: ['failed'],
    holders: ['pin:test', 'set:move/t1'],
    hasIndex: true,
  });
});

test('it refuses a publish whose holder is not a holder before it writes the index', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const publishing = ctx.source.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:',
    annotations: {},
  });

  const [outcome] = await Promise.allSettled([publishing]);

  expect({
    outcome: outcome.status,
    holders: await readArtifactHolders(ctx.source.db, image.id),
    hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
  }).toStrictEqual({ outcome: 'rejected', holders: ['pin:test'], hasIndex: false });
});

test.each([
  ['hold', 'running'],
  ['hold', 'succeeded'],
  ['seal', 'running'],
  ['seal', 'succeeded'],
  ['upload', 'running'],
  ['upload', 'succeeded'],
  ['index', 'running'],
  ['index', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it ends a publish that a restart cut when its %s step was %s with the set holder, because the index was written',
  async (step, state) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk');

    const cut = ctx.source.createHost({
      repositories: ctx.repositories,
      withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, step, state),
    });

    ignoreRejection(
      cut.sets.publishSet({
        name: 'move/t1',
        repository: 'registry',
        artifactIds: [image.id],
        holder: 'set:move/t1',
        annotations: {},
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, step, state);
    await ctx.source.createHost({ repositories: ctx.repositories }).runner.recover();

    const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

    expect({
      states: operations.map((operation) => operation.state),
      hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
      holders: await readArtifactHolders(ctx.source.db, image.id),
    }).toStrictEqual({
      states: ['succeeded'],
      hasIndex: true,
      holders: ['pin:test', 'set:move/t1'],
    });
  },
);

test.each([
  ['hold', 'running'],
  ['hold', 'succeeded'],
  ['seal', 'running'],
  ['seal', 'succeeded'],
  ['upload', 'running'],
  ['upload', 'succeeded'],
] as const)(
  'it ends a publish that a restart cut when its %s step was %s and whose registry then refuses the index as failed with no index and the set holder, until the caller drops it',
  async (step, state) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk');

    const cut = ctx.source.createHost({
      repositories: ctx.repositories,
      withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, step, state),
    });

    ignoreRejection(
      cut.sets.publishSet({
        name: 'move/t1',
        repository: 'registry',
        artifactIds: [image.id],
        holder: 'set:move/t1',
        annotations: {},
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, step, state);

    const refusing = ctx.source.createHost({
      repositories: {
        registry: {
          ...ctx.memory.repository,
          putIndex: () => Promise.reject(new Error('the registry refused the index')),
        },
      },
    });

    await refusing.runner.recover();

    const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);
    const holders = await readArtifactHolders(ctx.source.db, image.id);

    await ctx.source.artifacts.releaseArtifact(image.id, { holder: 'pin:test' });
    await ctx.source.artifacts.releaseArtifact(image.id, { holder: 'set:move/t1' });
    await ctx.source.retention.reconcile(ctx.source.reconcilerContext);

    expect({
      states: operations.map((operation) => operation.state),
      hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
      holders,
      rowsAfterDrop: await readArtifacts(ctx.source.db),
      keysAfterDrop: ctx.source.readStoredKeys(),
    }).toStrictEqual({
      states: ['failed'],
      hasIndex: false,
      holders: ['pin:test', 'set:move/t1'],
      rowsAfterDrop: [],
      keysAfterDrop: [],
    });
  },
);

test('it ends a publish cancelled after its index was written with the set holder', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const cut = ctx.source.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, 'index', 'succeeded'),
  });

  ignoreRejection(
    cut.sets.publishSet({
      name: 'move/t1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'set:move/t1',
      annotations: {},
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, 'index', 'succeeded');

  const [cutOperation] = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  invariant(cutOperation, 'the publish was queued');

  const restarted = ctx.source.createHost({ repositories: ctx.repositories });

  await restarted.runner.cancel(cutOperation.id);
  await restarted.runner.recover();

  const operation = await readOperation(ctx.source.db, cutOperation.id);

  expect({
    state: operation?.state,
    hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
    holders: await readArtifactHolders(ctx.source.db, image.id),
  }).toStrictEqual({
    state: 'cancelled',
    hasIndex: true,
    holders: ['pin:test', 'set:move/t1'],
  });
});

test('it holds the set holder from the end of the hold step, before any blob leaves the host', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const cut = ctx.source.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, 'hold', 'succeeded'),
  });

  ignoreRejection(
    cut.sets.publishSet({
      name: 'move/t1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'set:move/t1',
      annotations: {},
    }),
    'the cut host never finishes this call, and the test reads what it left',
  );

  await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, 'hold', 'succeeded');

  const [operation] = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  expect({
    holders: await readArtifactHolders(ctx.source.db, image.id),
    blobs: ctx.memory.readBlobDigests(),
  }).toStrictEqual({
    holders: [`operation:${operation?.id ?? ''}`, 'pin:test', 'set:move/t1'],
    blobs: [],
  });
});

test('it ends a publish as failed with the set holder when the restarted host has no repository before the index was tried', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const cut = ctx.source.createHost({
    repositories: ctx.repositories,
    withTransaction: ctx.makeCut(ctx.source, ARTIFACT_PUBLISH_KIND, 'upload', 'succeeded'),
  });

  ignoreRejection(
    cut.sets.publishSet({
      name: 'move/t1',
      repository: 'registry',
      artifactIds: [image.id],
      holder: 'set:move/t1',
      annotations: {},
    }),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await ctx.waitForStep(ctx.source, ARTIFACT_PUBLISH_KIND, 'upload', 'succeeded');
  await ctx.source.createHost({ repositories: {} }).runner.recover();

  const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  expect({
    states: operations.map((operation) => operation.state),
    holders: await readArtifactHolders(ctx.source.db, image.id),
  }).toStrictEqual({ states: ['failed'], holders: ['pin:test', 'set:move/t1'] });
});

test.each([
  ['a NUL', 'set:move\0t1'],
  ['a newline', 'set:move\nt1'],
  ['a C1 control', 'set:move\u0085t1'],
] as const)(
  'it refuses a publish whose holder holds %s with no blob, no index and no holder row',
  async (_name, holder) => {
    const ctx = await setupTest();
    const image = await ctx.source.createImage('imp-a', 'a disk');

    const publishing = ctx.source.sets.publishSet({
      name: 'move/t1',
      repository: 'registry',
      artifactIds: [image.id],
      holder,
      annotations: {},
    });

    const [outcome] = await Promise.allSettled([publishing]);

    expect({
      outcome: outcome.status,
      holders: await readArtifactHolders(ctx.source.db, image.id),
      blobs: ctx.memory.readBlobDigests(),
      hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
    }).toStrictEqual({ outcome: 'rejected', holders: ['pin:test'], blobs: [], hasIndex: false });
  },
);

test('it ends a publish whose index put and read-back both fail as failed, with the set holder and no index', async () => {
  const ctx = await setupTest();
  const image = await ctx.source.createImage('imp-a', 'a disk');

  const unreachable = ctx.source.createHost({
    repositories: {
      registry: {
        ...ctx.memory.repository,
        putIndex: () => Promise.reject(new Error('the registry is unreachable')),
        readIndex: () => Promise.reject(new Error('the registry is unreachable')),
      },
    },
  });

  const publishing = unreachable.sets.publishSet({
    name: 'move/t1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'set:move/t1',
    annotations: {},
  });

  const [outcome] = await Promise.allSettled([publishing]);
  const operations = await readOperationsOfKind(ctx.source.db, ARTIFACT_PUBLISH_KIND);

  expect({
    outcome: outcome.status,
    states: operations.map((operation) => operation.state),
    holders: await readArtifactHolders(ctx.source.db, image.id),
    hasIndex: (await ctx.memory.repository.readIndex('move/t1', ctx.signal)) !== undefined,
  }).toStrictEqual({
    outcome: 'rejected',
    states: ['failed'],
    holders: ['pin:test', 'set:move/t1'],
    hasIndex: false,
  });
});

test.each([
  ['stage', 'running'],
  ['stage', 'succeeded'],
  ['commit', 'running'],
  ['commit', 'succeeded'],
  ['release', 'running'],
] as const)(
  'it ends a fetch of a sleep that a restart cut when its %s step was %s with the whole artifact and no staged file',
  async (step, state) => {
    const ctx = await setupTest();

    const sleep = await ctx.source.createSleep(
      'imp-a',
      { vmstate: 'the vm state', mem: 'the memory' },
      { scope: { imp: 'imp-a' }, name: 'sleep' },
    );

    await ctx.source.sets.publishSet({
      name: 'set-1',
      repository: 'registry',
      artifactIds: [sleep.id],
      holder: 'pin:test',
      annotations: {},
    });

    const cut = ctx.target.createHost({
      repositories: ctx.repositories,
      withTransaction: ctx.makeCut(ctx.target, ARTIFACT_FETCH_KIND, step, state),
    });

    ignoreRejection(
      cut.sets.fetchSet({
        name: 'set-1',
        repository: { kind: 'registry' },
        holder: 'pin:fetched',
        tags: 'keep',
      }),
      'the cut host never finishes this call, and the test reads what recovery leaves',
    );

    await ctx.waitForStep(ctx.target, ARTIFACT_FETCH_KIND, step, state);
    await ctx.target.createHost({ repositories: ctx.repositories }).runner.recover();

    const operations = await readOperationsOfKind(ctx.target.db, ARTIFACT_FETCH_KIND);
    const rows = await readArtifacts(ctx.target.db);
    const breaks = await readArtifactInvariantBreaks(ctx.target);

    expect({
      states: operations.map((operation) => operation.state),
      keys: ctx.target.readStoredKeys(),
      files: ctx.target.readStoredNames(sleep.id),
      vmstate: ctx.target.readStoredFile(sleep.id, 'vmstate'),
      mem: ctx.target.readStoredFile(sleep.id, 'mem'),
      rows: rows.map((artifact) => artifact.id),
      breaks,
    }).toStrictEqual({
      states: ['succeeded'],
      keys: [sleep.id],
      files: ['mem', 'vmstate'],
      vmstate: 'the vm state',
      mem: 'the memory',
      rows: [sleep.id],
      breaks: [],
    });
  },
);

test.each(['xfs', 'zfs'] as const)(
  'it publishes the disk of a stopped imp as a move-disk on %s, fetches it, and lists no checkpoint',
  async (backend) => {
    const registry = createMemoryArtifactRepository();

    const ctx = await createTestBackendSets(backend, registry.repository);

    await ctx.source.seed.impDisk('imp-a', 'the disk of a stopped imp');

    const created = await ctx.host.artifacts.createArtifact({
      kind: 'move-disk',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'set:move/t1',
    });

    const disk = ctx.source.requireCreated(created);

    await ctx.host.sets.publishSet({
      name: 'move/t1',
      repository: 'registry',
      artifactIds: [disk.id],
      holder: 'set:move/t1',
      annotations: {},
    });

    const fetchedSet = await ctx.target.sets.fetchSet({
      name: 'move/t1',
      repository: { kind: 'registry' },
      holder: 'set:move/t1',
      tags: 'drop',
    });

    const [fetched] = fetchedSet.artifacts;

    const sourceCheckpoints = await listCheckpoints(ctx.source.db, 'imp-a');
    const targetCheckpoints = await listCheckpoints(ctx.target.db, 'imp-a');

    expect({
      id: disk.id,
      kind: disk.kind,
      fetched: { id: fetched?.id, kind: fetched?.kind, parts: fetched?.parts },
      bytes: ctx.target.readStoredFile(disk.id, 'disk.ext4'),
      sourceCheckpoints,
      targetCheckpoints,
    }).toStrictEqual({
      id: expect.stringMatching(/^md-/u),
      kind: 'move-disk',
      fetched: { id: disk.id, kind: 'move-disk', parts: ['disk'] },
      bytes: 'the disk of a stopped imp',
      sourceCheckpoints: [],
      targetCheckpoints: [],
    });
  },
);

test('it publishes a sealed artifact from the part digests that the seal stored, hashing no part', async () => {
  const hashed: string[] = [];

  const hashParts: RunPartHashes = (paths, signal) => {
    hashed.push(...paths);

    return runPartHashes(paths, signal, runCommand);
  };

  const memory = createMemoryArtifactRepository();

  const source = await createTestArtifactSets({
    repositories: { registry: memory.repository },
    hashParts,
  });

  const image = await source.createImage('imp-a', 'the disk');

  await source.artifacts.waitForSeals([image.id], new AbortController().signal);

  await source.sets.publishSet({
    name: 'set-1',
    repository: 'registry',
    artifactIds: [image.id],
    holder: 'pin:test',
    annotations: {},
  });

  const index = await memory.repository.readIndex('set-1', new AbortController().signal);

  expect({ hashed, published: index?.manifests.length }).toStrictEqual({
    hashed: [],
    published: 1,
  });
});
