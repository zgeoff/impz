import { expect, test } from 'bun:test';
import { runCommand } from '@impz/process-bun';
import { ignoreRejection } from '@zgeoff/std';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactInvariantBreaks } from '../../../test-utils/vm/read-artifact-invariant-breaks';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { runPartHashes } from './run-part-hashes';
import type { RunPartHashes } from './run-part-hashes';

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

  const sealWith = (hashParts: RunPartHashes) => {
    const stack = base.createStack({ hashParts });

    return () => stack.sealer.reconciler.reconcile(base.reconcilerContext);
  };

  const seal = sealWith((paths, signal) => runPartHashes(paths, signal, runCommand));

  return { ...base, create, readSealRows, sealWith, seal };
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

test('it stores the digest and size of each part, and the config digest, with the manifest digest', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  await ctx.seal();

  const row = await ctx.db
    .selectFrom('artifacts')
    .select('part_digests')
    .where('id', '=', created.id)
    .executeTakeFirst();

  expect(row?.part_digests).toBe(
    '{"configDigest":"sha256:c2dd60575bc96d36fd62a49f50a43319dd23d65d0115d46f7db4153cffa7a641","parts":{"disk":{"digest":"sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad","sizeBytes":3}}}',
  );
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

test('it seals a parent before its child and names the parent in the child', async () => {
  const hashed: string[] = [];

  const ctx = await setupTest();
  const parent = await ctx.create('checkpoint', 'parent');
  const child = await ctx.create('checkpoint', 'child', parent.id);

  const seal = ctx.sealWith((paths, signal) => {
    hashed.push(...paths.map((path) => path.split('/').at(-2) ?? ''));

    return runPartHashes(paths, signal, runCommand);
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

test('it leaves a child unsealed while its parent is migrated and nobody waits for it', async () => {
  const ctx = await setupTest();
  const parent = await ctx.seed.migratedArtifact({ kind: 'checkpoint' });
  const child = await ctx.create('checkpoint', 'child', parent.id);
  const result = await ctx.seal();
  const sealed = await readArtifacts(ctx.db);

  expect({
    result,
    digests: sealed.map((artifact) => [artifact.id, artifact.digest]),
  }).toStrictEqual({
    result: { outcome: 'unchanged', summary: 'sealed 0 and failed 0 artifact(s)' },
    digests: [
      [parent.id, null],
      [child.id, null],
    ],
  });
});

test('it leaves a grandchild unsealed while its grandparent is migrated and nobody waits for it', async () => {
  let hashed = 0;

  const ctx = await setupTest();
  const grandparent = await ctx.seed.migratedArtifact({ kind: 'checkpoint' });
  const parent = await ctx.create('checkpoint', 'parent', grandparent.id);
  const child = await ctx.create('checkpoint', 'child', parent.id);

  const seal = ctx.sealWith((paths, signal) => {
    hashed += 1;

    return runPartHashes(paths, signal, runCommand);
  });

  const result = await seal();
  const sealed = await readArtifacts(ctx.db);

  expect({
    hashed,
    result,
    digests: sealed.map((artifact) => [artifact.id, artifact.digest]),
  }).toStrictEqual({
    hashed: 0,
    result: { outcome: 'unchanged', summary: 'sealed 0 and failed 0 artifact(s)' },
    digests: [
      [grandparent.id, null],
      [parent.id, null],
      [child.id, null],
    ],
  });
});

test('it does not retry a grandparent that is in its backoff when its grandchild comes due', async () => {
  let calls = 0;

  const ctx = await setupTest();
  const grandparent = await ctx.create('checkpoint', 'grandparent');
  const parent = await ctx.create('checkpoint', 'parent', grandparent.id);

  await ctx.create('checkpoint', 'child', parent.id);

  const seal = ctx.sealWith(() => {
    calls += 1;

    return Promise.reject(new Error('the disk is unreadable'));
  });

  await seal();
  await seal();

  expect(calls).toBe(1);
});

test('it seals a migrated parent and its child once the child is demanded', async () => {
  const ctx = await setupTest();
  const parent = await ctx.seed.migratedArtifact({ kind: 'checkpoint' });
  const child = await ctx.create('checkpoint', 'child', parent.id);

  await ctx.sealer.demandSeals([child.id]);

  const result = await ctx.seal();
  const sealed = await readArtifacts(ctx.db);

  expect({
    result,
    digests: sealed.map((artifact) => [artifact.id, artifact.digest]),
  }).toStrictEqual({
    result: { outcome: 'changed', summary: 'sealed 2 and failed 0 artifact(s)' },
    digests: [
      [parent.id, expect.stringMatching(/^sha256:[0-9a-f]{64}$/u)],
      [child.id, expect.stringMatching(/^sha256:[0-9a-f]{64}$/u)],
    ],
  });
});

test('it does not retry a parent that is in its backoff when its child comes due', async () => {
  let calls = 0;

  const ctx = await setupTest();
  const parent = await ctx.create('checkpoint', 'parent');

  await ctx.create('checkpoint', 'child', parent.id);

  const seal = ctx.sealWith(() => {
    calls += 1;

    return Promise.reject(new Error('the disk is unreadable'));
  });

  await seal();
  await seal();

  expect(calls).toBe(1);
});

test('it records a failed seal and retries it only after the backoff', async () => {
  let calls = 0;

  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  const seal = ctx.sealWith((paths, signal) => {
    calls += 1;

    return calls === 1
      ? Promise.reject(new Error('the disk is unreadable'))
      : runPartHashes(paths, signal, runCommand);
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
  const created = await ctx.seed.migratedArtifact();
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

test('it writes no digest for a row that turns removing while it hashes', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('image', 'a');

  const seal = ctx.sealWith(async (paths, signal) => {
    await ctx.artifacts.releaseArtifact(created.id, { holder: 'pin:a' });
    await ctx.refusedRetention.reconcile(ctx.reconcilerContext).catch(() => null);

    return runPartHashes(paths, signal, runCommand);
  });

  await seal();

  const artifacts = await readArtifacts(ctx.db);

  expect(artifacts).toStrictEqual([
    { ...created, state: 'removing', digest: null, sealError: null },
  ]);
});

test('it skips a removing row', async () => {
  const ctx = await setupTest();

  await ctx.seed.removingArtifact();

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

  const seal = ctx.sealWith(async (paths, signal) => {
    started.resolve();

    await hashing.promise;

    return runPartHashes(paths, signal, runCommand);
  });

  const sealing = seal();

  await started.promise;

  const second = await ctx.create('image', 'b');

  hashing.resolve();

  await sealing;

  expect(second.state).toBe('ready');
});

test('it seals an artifact that a restart cut while it hashed, and leaves no stray files', async () => {
  const ctx = await setupTest();
  const created = await ctx.create('checkpoint', 'a');

  const reached = Promise.withResolvers<void>();

  const cut = ctx.sealWith(() => {
    reached.resolve();

    return ctx.stop();
  });

  ignoreRejection(
    cut(),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await reached.promise;

  await ctx.seal();

  const artifacts = await readArtifacts(ctx.db);
  const breaks = await readArtifactInvariantBreaks(ctx);

  expect(artifacts).toStrictEqual([
    { ...created, digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u), sealError: null },
  ]);

  expect(breaks).toStrictEqual([]);
});
