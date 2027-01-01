import { expect, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifactInvariantBreaks } from '../../../test-utils/vm/read-artifact-invariant-breaks';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';

const IS_ROOT = process.getuid?.() === 0;

function setupTest() {
  return createTestArtifacts();
}

test('it keeps an artifact that a tag names', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const taggedResult = await ctx.artifacts.createArtifact({
    kind: 'boot-template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag: { scope: 'boot', name: 'default' },
  });

  const tagged = ctx.requireCreated(taggedResult);

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect({
    artifacts: await readArtifacts(ctx.db),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({ artifacts: [tagged], keys: [tagged.id] });
});

test('it keeps an artifact that a holder names', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const heldResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const held = ctx.requireCreated(heldResult);

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect({
    artifacts: await readArtifacts(ctx.db),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({ artifacts: [held], keys: [held.id] });
});

test('it removes files after the last hold is dropped, and keeps them while any hold stays', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const createdResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'imp:imp-a',
  });

  const artifact = ctx.requireCreated(createdResult);

  await ctx.artifacts.holdArtifact(artifact.id, { holder: 'pin:kept' });
  await ctx.artifacts.releaseArtifact(artifact.id, { holder: 'imp:imp-a' });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  const keysWhileHeld = ctx.readStoredKeys();

  await ctx.artifacts.releaseArtifact(artifact.id, { holder: 'pin:kept' });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect({
    keysWhileHeld,
    keys: ctx.readStoredKeys(),
    artifacts: await readArtifacts(ctx.db),
  }).toStrictEqual({ keysWhileHeld: [artifact.id], keys: [], artifacts: [] });
});

test('it removes the files and the row of an artifact with no tag and no holder', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const result = await ctx.retention.reconcile(ctx.reconcilerContext);

  expect({
    result,
    artifacts: await readArtifacts(ctx.db),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({
    result: { outcome: 'changed', summary: 'marked 1 and removed 1 artifact(s)' },
    artifacts: [],
    keys: [],
  });
});

test('it removes an artifact after its last tag is released', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const tag = { scope: { imp: 'imp-a' }, name: 'before-upgrade' };

  const labelledResult = await ctx.artifacts.createArtifact({
    kind: 'checkpoint',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    tag,
  });

  const labelled = ctx.requireCreated(labelledResult);

  await ctx.artifacts.releaseArtifact(labelled.id, { tag });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  const artifacts = await readArtifacts(ctx.db);

  expect(artifacts).toStrictEqual([]);
});

test.skipIf(IS_ROOT)('it keeps a row that is being removed when its files stay', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const orphanResult = await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const orphan = ctx.requireCreated(orphanResult);

  ctx.blockRemoval();

  const failed = ctx.retention.reconcile(ctx.reconcilerContext);

  await expect(failed).rejects.toThrow(/Permission denied|EACCES/u);

  const artifactsRows = await readArtifacts(ctx.db);

  expect({
    artifacts: artifactsRows.map((artifact) => [artifact.id, artifact.state]),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({ artifacts: [[orphan.id, 'removing']], keys: [orphan.id] });
});

test.skipIf(IS_ROOT)(
  'it removes a row that stayed on the next pass, once its files can go',
  async () => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    await ctx.artifacts.createArtifact({
      kind: 'template',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
    });

    ctx.blockRemoval();

    await ctx.retention.reconcile(ctx.reconcilerContext).catch(() => null);

    ctx.allowRemoval();

    await ctx.retention.reconcile(ctx.reconcilerContext);

    expect({
      artifacts: await readArtifacts(ctx.db),
      keys: ctx.readStoredKeys(),
    }).toStrictEqual({ artifacts: [], keys: [] });
  },
);

test.skipIf(IS_ROOT)(
  'it keeps the hold of a child on its parent while the files of the child stay',
  async () => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const parentResult = await ctx.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'pin:owner',
    });

    const parent = ctx.requireCreated(parentResult);

    const childResult = await ctx.artifacts.createArtifact({
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      parentId: parent.id,
      source: { kind: 'imp-disk', impId: 'imp-a' },
    });

    const child = ctx.requireCreated(childResult);

    await ctx.artifacts.releaseArtifact(parent.id, { holder: 'pin:owner' });

    ctx.blockRemoval();

    await ctx.retention.reconcile(ctx.reconcilerContext).catch(() => null);

    const holders = await readArtifactHolders(ctx.db, parent.id);

    expect(holders).toStrictEqual([`artifact:${child.id}`]);
  },
);

test('it removes a parent on the pass after its child is gone', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const parent = ctx.requireCreated(parentResult);

  await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  await ctx.artifacts.releaseArtifact(parent.id, { holder: 'pin:owner' });
  await ctx.retention.reconcile(ctx.reconcilerContext);

  const afterChild = await readArtifactHolders(ctx.db, parent.id);

  await ctx.retention.reconcile(ctx.reconcilerContext);

  expect({
    holdersAfterChild: afterChild,
    artifacts: await readArtifacts(ctx.db),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({ holdersAfterChild: [], artifacts: [], keys: [] });
});

test('it keeps the files and the row of a parent while its child row exists', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const parent = ctx.requireCreated(parentResult);

  const childResult = await ctx.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:child-owner',
  });

  const child = ctx.requireCreated(childResult);

  await ctx.artifacts.releaseArtifact(parent.id, { holder: 'pin:owner' });
  await ctx.artifacts.releaseArtifact(parent.id, { holder: `artifact:${child.id}` });

  const outcome = await ctx.retention.reconcile(ctx.reconcilerContext);
  const rows = await readArtifacts(ctx.db);

  expect({
    outcome: outcome.outcome,
    ids: rows.map((artifact) => artifact.id).toSorted(),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({
    outcome: 'unchanged',
    ids: [parent.id, child.id].toSorted(),
    keys: [parent.id, child.id].toSorted(),
  });
});

test('it shares one more pass between the callers that arrive during a pass', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  const ids: string[] = [];

  for (const label of ['one', 'two', 'three']) {
    const tag = { scope: { imp: 'imp-a' }, name: label };

    const result = await ctx.artifacts.createArtifact({
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      tag,
    });

    const artifact = ctx.requireCreated(result);

    await ctx.artifacts.releaseArtifact(artifact.id, { tag });

    ids.push(artifact.id);
  }

  const removals: string[] = [];

  const host = ctx.createStack({
    storage: {
      ...ctx.storage,
      removeArtifact: (key) => {
        removals.push(key);

        return ctx.storage.removeArtifact(key);
      },
    },
  });

  const results = await Promise.all(
    Array.from({ length: 12 }, () => host.retention.reconcile(ctx.reconcilerContext)),
  );

  const [first] = results;

  expect({
    passes: new Set(results).size,
    firstPassCallers: results.filter((result) => result === first).length,
    removals: removals.toSorted(),
    artifacts: await readArtifacts(ctx.db),
    keys: ctx.readStoredKeys(),
  }).toStrictEqual({
    passes: 2,
    firstPassCallers: 1,
    removals: ids.toSorted(),
    artifacts: [],
    keys: [],
  });
});

test.each([
  { name: 'removes its files', isFailing: false },
  { name: 'fails', isFailing: true },
])(
  'it removes an artifact released during a pass before that caller hears back, when the pass $name',
  async (row) => {
    const ctx = await setupTest();

    await ctx.seed.impDisk('imp-a', 'disk of a');

    const firstResult = await ctx.artifacts.createArtifact({
      kind: 'template',
      origin: null,
      source: { kind: 'imp-disk', impId: 'imp-a' },
    });

    const first = ctx.requireCreated(firstResult);
    const tag = { scope: { imp: 'imp-a' }, name: 'late' };

    const lateResult = await ctx.artifacts.createArtifact({
      kind: 'checkpoint',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      tag,
    });

    const late = ctx.requireCreated(lateResult);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const removals: string[] = [];

    const host = ctx.createStack({
      storage: {
        ...ctx.storage,
        removeArtifact: async (key) => {
          removals.push(key);

          if (removals.length === 1) {
            started.resolve();

            await gate.promise;

            if (row.isFailing) {
              throw new Error('target is busy');
            }
          }

          await ctx.storage.removeArtifact(key);
        },
      },
    });

    const running = host.retention.reconcile(ctx.reconcilerContext);

    ignoreRejection(running, 'the test reads what the next pass leaves');

    await started.promise;

    await ctx.artifacts.releaseArtifact(late.id, { tag });

    const next = host.retention.reconcile(ctx.reconcilerContext);

    gate.resolve();

    await next;

    expect({
      artifacts: await readArtifacts(ctx.db),
      keys: ctx.readStoredKeys(),
      removed: [...new Set(removals)].toSorted(),
    }).toStrictEqual({
      artifacts: [],
      keys: [],
      removed: [first.id, late.id].toSorted(),
    });
  },
);

test('it tells a caller that arrives during a pass when the next pass fails', async () => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  await ctx.artifacts.createArtifact({
    kind: 'template',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const attempts = { count: 0 };

  const host = ctx.createStack({
    storage: {
      ...ctx.storage,
      removeArtifact: () => {
        attempts.count += 1;

        return Promise.reject(new Error(`attempt ${String(attempts.count)} is refused`));
      },
    },
  });

  ignoreRejection(
    host.retention.reconcile(ctx.reconcilerContext),
    'the test reads what the next pass reports',
  );

  const next = host.retention.reconcile(ctx.reconcilerContext);

  await expect(next).rejects.toThrow('attempt 2 is refused');
});

test.each([
  { name: 'before the files go', isAfterFiles: false },
  { name: 'after the files go and before the row does', isAfterFiles: true },
])('it finishes a removal that a restart cut $name, leaving no row and no files', async (row) => {
  const ctx = await setupTest();

  await ctx.seed.impDisk('imp-a', 'disk of a');

  await ctx.artifacts.createArtifact({
    kind: 'image',
    origin: null,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const cut = ctx.createStack({
    storage: {
      ...ctx.storage,
      removeArtifact: async (key) => {
        if (row.isAfterFiles) {
          await ctx.storage.removeArtifact(key);
        }

        return ctx.stop();
      },
    },
  });

  ignoreRejection(
    cut.retention.reconcile(ctx.reconcilerContext),
    'the cut host never finishes this call, and the test reads what recovery leaves',
  );

  await waitFor(async () => {
    const rows = await readArtifacts(ctx.db);

    expect(rows.map((artifact) => artifact.state)).toStrictEqual(['removing']);
  });

  await ctx.retention.reconcile(ctx.reconcilerContext);

  const artifacts = await readArtifacts(ctx.db);
  const breaks = await readArtifactInvariantBreaks(ctx);

  expect({ artifacts, keys: ctx.readStoredKeys(), breaks }).toStrictEqual({
    artifacts: [],
    keys: [],
    breaks: [],
  });
});
