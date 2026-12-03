import { expect, test } from 'bun:test';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { runPartHashes } from './run-part-hashes';
import type { RunPartHashes } from './run-part-hashes';

const IS_ROOT = process.getuid?.() === 0;

// Every disk holds the bytes `abc`. The digests below come from sha256sum over the canonical
// manifest text of each artifact, so the test does not reuse the code it checks.
async function setupTest() {
  const base = await createTestArtifacts();

  await base.seed.impDisk('imp-a', 'abc');

  const create = async (
    kind: 'image' | 'template' | 'checkpoint',
    holder: string,
    parentId?: string,
  ) => {
    const result = await base.artifacts.createArtifact({
      kind,
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: `pin:${holder}`,
      ...(parentId !== undefined && { parentId }),
    });

    return base.requireCreated(result);
  };

  const readSealRows = () =>
    base.db
      .selectFrom('artifacts')
      .select(['id', 'seal_failures', 'seal_retry_at', 'seal_deferred'])
      .orderBy('id')
      .execute();

  const defer = (id: string) =>
    base.db.updateTable('artifacts').set({ seal_deferred: 1 }).where('id', '=', id).execute();

  const sealWith = (hashParts: RunPartHashes) => {
    const stack = base.createStack({ hashParts });

    return () => stack.sealer.reconciler.reconcile(base.reconcilerContext);
  };

  const seal = sealWith(runPartHashes);

  return { ...base, create, readSealRows, defer, sealWith, seal };
}

test('it writes the manifest digest of an artifact and clears its seal error', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');
  const result = await ctx.seal();
  const artifacts = await readArtifacts(ctx.db);

  expect({ result, artifacts }).toStrictEqual({
    result: { outcome: 'changed', summary: 'sealed 1 and failed 0 artifact(s)' },
    artifacts: [
      {
        ...created,
        digest: 'sha256:4e35eace86730428ea87a27a90fdebc3c8b6e29c1c679b0f8d279457d160b0b0',
        sealError: null,
      },
    ],
  });
});

test('it gives the same digest to the same bytes in two artifacts with other IDs and times', async () => {
  const ctx = await setupTest();
  const first = await ctx.create('template', 'one');

  ctx.clock.advance(60_000);

  const second = await ctx.create('template', 'two');

  await ctx.seal();

  const sealed = await readArtifacts(ctx.db);

  expect({
    ids: sealed.map((artifact) => artifact.id).toSorted(),
    digests: sealed.map((artifact) => artifact.digest),
  }).toStrictEqual({
    ids: [first.id, second.id].toSorted(),
    digests: [
      'sha256:da90b8dbe143b1bb2991bb7fb5fef78c59ee9d084ecdcbe48da2ecb5677d1f16',
      'sha256:da90b8dbe143b1bb2991bb7fb5fef78c59ee9d084ecdcbe48da2ecb5677d1f16',
    ],
  });
});

test('it seals an unsealed parent before its child and names the parent in the child', async () => {
  const hashed: string[] = [];

  const ctx = await setupTest();
  const parent = await ctx.create('checkpoint', 'parent');
  const child = await ctx.create('checkpoint', 'child', parent.id);

  // the seal leaves a deferred parent alone, so it picks the child first
  await ctx.defer(parent.id);

  const seal = ctx.sealWith((paths) => {
    hashed.push(...paths.map((path) => path.split('/').at(-2) ?? ''));

    return runPartHashes(paths);
  });

  await seal();

  const sealed = await readArtifacts(ctx.db);

  expect({
    hashed,
    digests: sealed.map((artifact) => [artifact.id, artifact.digest]),
  }).toStrictEqual({
    hashed: [parent.id, child.id],
    digests: [
      [parent.id, 'sha256:c562c054113846c1bdec9d348d638898646a2aacb0bbc7e7617d0d72e4b686ae'],
      [child.id, 'sha256:8c94b3752d7a4ca554cfcf696e345091e33314f85c5f1c6f3b167f2e939adc03'],
    ],
  });
});

test('it records a failed seal and retries it only after the backoff', async () => {
  let calls = 0;

  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  const seal = ctx.sealWith((paths) => {
    calls += 1;

    return calls === 1 ? Promise.reject(new Error('the disk is unreadable')) : runPartHashes(paths);
  });

  const failed = await seal();
  const afterFailure = await readArtifacts(ctx.db);
  const failureRows = await ctx.readSealRows();
  const early = await seal();

  ctx.clock.advance(10_000);

  const retried = await seal();
  const after = await readArtifacts(ctx.db);
  const rows = await ctx.readSealRows();

  expect({
    failed,
    sealError: afterFailure[0]?.sealError,
    failureRows,
    early,
    retried,
    after,
    rows,
  }).toStrictEqual({
    failed: { outcome: 'changed', summary: 'sealed 0 and failed 1 artifact(s)' },
    sealError: 'the disk is unreadable',
    failureRows: [
      {
        id: created.id,
        seal_failures: 1,
        seal_retry_at: Date.UTC(2026, 0, 1) + 10_000,
        seal_deferred: 0,
      },
    ],
    early: { outcome: 'unchanged', summary: 'sealed 0 and failed 0 artifact(s)' },
    retried: { outcome: 'changed', summary: 'sealed 1 and failed 0 artifact(s)' },
    after: [
      {
        ...created,
        digest: 'sha256:4e35eace86730428ea87a27a90fdebc3c8b6e29c1c679b0f8d279457d160b0b0',
        sealError: null,
      },
    ],
    rows: [{ id: created.id, seal_failures: 0, seal_retry_at: null, seal_deferred: 0 }],
  });
});

test('it counts each failure and doubles the wait', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  const seal = ctx.sealWith(() => Promise.reject(new Error('no')));

  await seal();

  ctx.clock.advance(10_000);

  await seal();

  const rows = await ctx.readSealRows();

  expect(rows).toStrictEqual([
    {
      id: created.id,
      seal_failures: 2,
      seal_retry_at: Date.UTC(2026, 0, 1) + 10_000 + 20_000,
      seal_deferred: 0,
    },
  ]);
});

test('it skips a migrated artifact until something demands its digest', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  await ctx.defer(created.id);

  const skipped = await ctx.seal();

  await ctx.sealer.demandSeals([created.id]);

  const sealed = await ctx.seal();
  const artifacts = await readArtifacts(ctx.db);

  expect({ skipped, sealed, digest: artifacts[0]?.digest }).toStrictEqual({
    skipped: { outcome: 'unchanged', summary: 'sealed 0 and failed 0 artifact(s)' },
    sealed: { outcome: 'changed', summary: 'sealed 1 and failed 0 artifact(s)' },
    digest: 'sha256:4e35eace86730428ea87a27a90fdebc3c8b6e29c1c679b0f8d279457d160b0b0',
  });
});

test.skipIf(IS_ROOT)(
  'it writes no digest for a row that turns removing while it hashes',
  async () => {
    const ctx = await setupTest();
    const created = await ctx.create('image', 'a');

    // retention marks the row removing, and its files stay because the removal is refused
    const seal = ctx.sealWith(async (paths) => {
      await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:a' });

      ctx.blockRemoval();

      await ctx.retention.reconcile(ctx.reconcilerContext).catch(() => {});

      return runPartHashes(paths);
    });

    await seal();

    const artifacts = await readArtifacts(ctx.db);

    expect(artifacts).toStrictEqual([
      { ...created, state: 'removing', digest: null, sealError: null },
    ]);
  },
);

test('it skips a removing row', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  await ctx.db
    .updateTable('artifacts')
    .set({ state: 'removing' })
    .where('id', '=', created.id)
    .execute();

  const result = await ctx.seal();
  const artifacts = await readArtifacts(ctx.db);

  expect({ result, digest: artifacts[0]?.digest }).toStrictEqual({
    result: { outcome: 'unchanged', summary: 'sealed 0 and failed 0 artifact(s)' },
    digest: null,
  });
});

test('it does not block a create while a seal hashes', async () => {
  const hashing = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();

  const ctx = await setupTest();

  await ctx.create('image', 'a');

  const seal = ctx.sealWith(async (paths) => {
    started.resolve();

    await hashing.promise;

    return runPartHashes(paths);
  });

  const sealing = seal();

  await started.promise;

  const second = await ctx.create('image', 'b');

  hashing.resolve();

  await sealing;

  expect(second.state).toBe('ready');
});
