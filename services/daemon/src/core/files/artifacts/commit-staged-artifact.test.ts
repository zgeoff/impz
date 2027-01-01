import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toSettledResult } from '@zgeoff/std';
import { buildMockNewImp } from '../../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../../test-utils/platform/create-imp';
import { seedOperation } from '../../../test-utils/platform/seed-operation';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { buildSleepStageKey } from '../../../vm/storage/build-sleep-stage-key';
import { readLiveStorage } from '../read-live-storage';

async function setupTest() {
  const ctx = await createTestArtifacts();

  const operationId = '0193aaaa-bbbb-4ccc-8ddd-eeeeffff0001';
  const sleepTag = { scope: { imp: 'imp-a' }, name: 'sleep' } as const;

  const stage = async (id: string, mem: string) => {
    const key = buildSleepStageKey('imp-a', id);

    const directory = await ctx.storage.openStage(key);

    writeFileSync(join(directory, 'vmstate'), 'vmstate');
    writeFileSync(join(directory, 'mem'), mem);

    return key;
  };

  return { ...ctx, operationId, sleepTag, stage };
}

test('#commitStaged makes the staged folder a tagged sleep artifact with its meta', async () => {
  const ctx = await setupTest();
  const stageKey = await ctx.stage(ctx.operationId, 'memory');

  const artifact = await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: { memoryMib: 256 },
    tag: ctx.sleepTag,
  });

  const tagged = await ctx.artifacts.readTagged(ctx.sleepTag);

  expect({
    artifact: {
      kind: artifact.kind,
      origin: artifact.origin,
      parts: artifact.parts,
      meta: artifact.meta,
      parentId: artifact.parentId,
    },
    tagged: tagged?.id,
    memory: ctx.readStoredFile(artifact.storageKey, 'mem'),
  }).toStrictEqual({
    artifact: {
      kind: 'sleep',
      origin: { impId: 'imp-a' },
      parts: ['vmstate', 'mem'],
      meta: { memoryMib: 256 },
      parentId: null,
    },
    tagged: artifact.id,
    memory: 'memory',
  });
});

test('#commitStaged returns the artifact of the first run when the operation reruns it', async () => {
  const ctx = await setupTest();
  const stageKey = await ctx.stage(ctx.operationId, 'memory');

  const request = {
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: {},
    tag: ctx.sleepTag,
  } as const;

  const first = await ctx.artifacts.commitStaged(request);
  const second = await ctx.artifacts.commitStaged(request);

  expect(second).toStrictEqual(first);
});

test('#commitStaged gives a second artifact of the operation the ID its name sets', async () => {
  const ctx = await setupTest();
  const firstKey = await ctx.stage(ctx.operationId, 'first');

  const first = await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey: firstKey,
    parts: ['vmstate', 'mem'],
    meta: {},
  });

  const secondKey = await ctx.stage(ctx.operationId, 'second');

  const second = await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    name: `${ctx.operationId}-seal`,
    stageKey: secondKey,
    parts: ['vmstate', 'mem'],
    meta: {},
  });

  expect({
    first: first.id,
    second: second.id,
    memory: ctx.readStoredFile(second.storageKey, 'mem'),
  }).toStrictEqual({
    first: `sl-${ctx.operationId}`,
    second: `sl-${ctx.operationId}-seal`,
    memory: 'second',
  });
});

test('#commitStaged moves the sleep tag and drops the holds that the request releases', async () => {
  const ctx = await setupTest();
  const stageKey = await ctx.stage(ctx.operationId, 'old');

  const old = await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: {},
    tag: ctx.sleepTag,
    holder: 'imp:imp-a',
  });

  const secondId = '0193aaaa-bbbb-4ccc-8ddd-eeeeffff0002';

  const secondStage = await ctx.stage(secondId, 'new');

  const next = await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: secondId,
    stageKey: secondStage,
    parts: ['vmstate', 'mem'],
    meta: {},
    tag: ctx.sleepTag,
    releases: [{ artifactId: old.id, holder: 'imp:imp-a' }],
  });

  const tagged = await ctx.artifacts.readTagged(ctx.sleepTag);
  const oldHolders = await readArtifactHolders(ctx.db, old.id);

  expect({ tagged: tagged?.id, oldHolders }).toStrictEqual({ tagged: next.id, oldHolders: [] });
});

test('#commitStaged takes the staging folder away from the imp', async () => {
  const ctx = await setupTest();
  const stageKey = await ctx.stage(ctx.operationId, 'memory');
  const directory = await ctx.storage.openStage(stageKey);

  await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: {},
    tag: ctx.sleepTag,
  });

  const isMemoryLeft = await Bun.file(join(directory, 'mem')).exists();

  expect(isMemoryLeft).toBeFalse();
});

test('#commitStaged drops every hold of a holder on the artifacts of a kind', async () => {
  const ctx = await setupTest();
  const stageKey = await ctx.stage(ctx.operationId, 'memory');

  const template = await ctx.artifacts.commitStaged({
    kind: 'boot-template',
    origin: null,
    operationId: '0193aaaa-bbbb-4ccc-8ddd-eeeeffff0002',
    stageKey: await ctx.stage('0193aaaa-bbbb-4ccc-8ddd-eeeeffff0002', 'template memory'),
    parts: ['vmstate', 'mem'],
    meta: { memoryMib: 256 },
    tag: { scope: 'boot', name: 'key-a' },
  });

  await ctx.artifacts.holdArtifact(template.id, { holder: 'imp:imp-a' });
  await ctx.artifacts.holdArtifact(template.id, { holder: 'imp:imp-b' });

  await ctx.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: { memoryMib: 256 },
    tag: ctx.sleepTag,
    releaseKinds: [{ kind: 'boot-template', holder: 'imp:imp-a' }],
  });

  const holders = await readArtifactHolders(ctx.db, template.id);

  expect(holders).toStrictEqual(['imp:imp-b']);
});

test('#commitStaged keeps its files through a sweep that runs between the rename and the row', async () => {
  const ctx = await setupTest();

  await createImp(ctx.db, buildMockNewImp({ id: 'imp-a', imageArtifactId: null }));

  const stageKey = await ctx.stage(ctx.operationId, 'memory');

  const dropped: unknown[] = [];

  const probing = ctx.createStack({
    storage: {
      ...ctx.storage,
      openPart: async (key, part) => {
        const swept = await ctx.storage.dropUnnamed(
          () => readLiveStorage(ctx.db, ctx.publishingKeys),
          { isDryRun: false, isOrphans: true },
        );

        dropped.push(...swept.dropped);

        return ctx.storage.openPart(key, part);
      },
    },
  });

  const artifact = await probing.artifacts.commitStaged({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    operationId: ctx.operationId,
    stageKey,
    parts: ['vmstate', 'mem'],
    meta: {},
    tag: ctx.sleepTag,
  });

  expect({
    dropped,
    memory: ctx.readStoredFile(artifact.storageKey, 'mem'),
    publishing: [...ctx.publishingKeys],
  }).toStrictEqual({ dropped: [], memory: 'memory', publishing: [] });
});

test('#commitStaged leaves the files of a failed commit for a rerun of its open operation', async () => {
  const ctx = await setupTest();

  await createImp(ctx.db, buildMockNewImp({ id: 'imp-a', imageArtifactId: null }));

  const operationId = await seedOperation(ctx.db, {
    kind: 'sleep',
    params: {},
    targetId: 'imp-a',
    state: 'queued',
    nowMs: 1_800_000_000_000,
  });

  const request = {
    kind: 'sleep' as const,
    origin: { impId: 'imp-a' },
    operationId,
    stageKey: await ctx.stage(operationId, 'memory'),
    parts: ['vmstate' as const, 'mem' as const],
    meta: {},
    tag: ctx.sleepTag,
  };

  ctx.db.sqlite.run(`
    CREATE TEMP TRIGGER cut_commit BEFORE INSERT ON artifacts
    BEGIN SELECT RAISE(ABORT, 'cut commit'); END;
  `);

  const cut = await toSettledResult(ctx.artifacts.commitStaged(request));

  await ctx.storage.dropUnnamed(() => readLiveStorage(ctx.db, ctx.publishingKeys), {
    isDryRun: false,
    isOrphans: true,
  });

  ctx.db.sqlite.run('DROP TRIGGER cut_commit');

  const artifact = await ctx.artifacts.commitStaged(request);

  expect({
    cut: cut.status,
    memory: ctx.readStoredFile(artifact.storageKey, 'mem'),
    publishing: [...ctx.publishingKeys],
  }).toStrictEqual({ cut: 'rejected', memory: 'memory', publishing: [] });
});

test('#commitStaged lets a sweep remove the files of a failed commit that no work reruns', async () => {
  const ctx = await setupTest();

  await createImp(ctx.db, buildMockNewImp({ id: 'imp-a', imageArtifactId: null }));

  const stageKey = await ctx.stage(ctx.operationId, 'template memory');

  ctx.db.sqlite.run(`
    CREATE TEMP TRIGGER cut_commit BEFORE INSERT ON artifacts
    BEGIN SELECT RAISE(ABORT, 'cut commit'); END;
  `);

  const cut = await toSettledResult(
    ctx.artifacts.commitStaged({
      kind: 'boot-template',
      origin: null,
      operationId: ctx.operationId,
      stageKey,
      parts: ['vmstate', 'mem'],
      meta: {},
      tag: { scope: 'boot', name: 'key-a' },
    }),
  );

  const swept = await ctx.storage.dropUnnamed(() => readLiveStorage(ctx.db, ctx.publishingKeys), {
    isDryRun: false,
    isOrphans: true,
  });

  expect({ cut: cut.status, swept }).toStrictEqual({
    cut: 'rejected',
    swept: { dropped: [{ kind: 'artifact', id: `bt-${ctx.operationId}` }], kept: [] },
  });
});
