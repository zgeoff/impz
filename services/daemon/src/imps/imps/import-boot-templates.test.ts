import { expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBootTemplates } from '../../core/life/templates/boot-templates';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildStubTemplateVm } from '../../test-utils/vm/build-stub-template-vm';
import { createTestArtifacts } from '../../test-utils/vm/create-test-artifacts';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { seedLegacyTemplateFolder } from '../../test-utils/vm/seed-legacy-template-folder';
import { buildTemplateKey } from '../../vm/backends/firecracker/build-template-key';
import { TEMPLATE_WORK } from '../../vm/backends/firecracker/list-template-work';
import { readBootTemplates } from '../../vm/storage/artifacts/read-boot-templates';
import { buildTemplatesDir } from '../../vm/storage/build-imp-paths';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { importBootTemplates } from './import-boot-templates';

async function setupTest() {
  captureImpdLogs();

  const stack = await createTestArtifacts();

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
    reserveBytes: null,
  });

  const identity = buildMockHostIdentity();

  const store = createBootTemplates({
    now: Date.now,
    dataDir: stack.dataDir,
    db: stack.db,
    artifacts: stack.artifacts,
    storage: stack.storage,
    identity,
    bootReservePercent: 50,
    ramBudgetMib: 8192,
    buildKey: buildTemplateKey,
    work: TEMPLATE_WORK,
    buildVm: buildStubTemplateVm(diskBudget).buildVm,
    probeBuildGone: () => false,
    removeBuildJail: () => Promise.resolve(),
    lockMemory: mock(() => Promise.resolve({ errno: 12 })),
    cgroups: { isEnforced: false, probeExclusive: () => false },
    admission: {
      observeSurvivor: () => {},
      admit: mock(() => Promise.resolve()),
      release: mock(() => {}),
    },
    diskBudget,
  });

  return { stack, store, readTags: () => readBootTemplates(stack.db) };
}

test('it makes a template folder with a whole meta.json a tagged boot-template artifact in place', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const directory = await seedLegacyTemplateFolder(ctx.stack, built.key);

  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });

  const [template] = await ctx.readTags();

  expect(template).toMatchObject({
    key: built.key,
    artifact: {
      kind: 'boot-template',
      storageKey: `templates/${built.key}`,
      parts: ['vmstate', 'mem'],
      meta: { buildId: built.buildId, memoryMib: 512 },
    },
  });

  expect(existsSync(join(directory, 'mem'))).toBeTrue();
});

test('it defers the seal of the artifact that it imports', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await seedLegacyTemplateFolder(ctx.stack, built.key);
  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });

  const rows = await ctx.stack.db
    .selectFrom('artifacts')
    .select(['kind', 'seal_deferred', 'digest'])
    .execute();

  expect(rows).toStrictEqual([{ kind: 'boot-template', seal_deferred: 1, digest: null }]);
});

test('it lets a restore use the template that it imported, from where the folder lies', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const directory = await seedLegacyTemplateFolder(ctx.stack, built.key);

  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });

  const found = await ctx.store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(found).toMatchObject({
    key: built.key,
    buildId: built.buildId,
    vmstate: join(directory, 'vmstate'),
    memFile: join(directory, 'mem'),
  });
});

test('it removes a template folder with no whole meta.json', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const directory = await seedLegacyTemplateFolder(ctx.stack, built.key, { isMetaWritten: false });

  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });

  expect({ tags: await ctx.readTags(), isFolderThere: existsSync(directory) }).toStrictEqual({
    tags: [],
    isFolderThere: false,
  });
});

test('it removes a template folder whose meta.json is cut short', async () => {
  const ctx = await setupTest();

  const directory = join(buildTemplatesDir(ctx.stack.dataDir), 'cut');

  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'meta.json'), '{"buildId": "b');

  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });

  expect(existsSync(directory)).toBeFalse();
});

test('it finds the rows of an earlier run and imports nothing again', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await seedLegacyTemplateFolder(ctx.stack, built.key);
  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });
  await importBootTemplates({ db: ctx.stack.db, dataDir: ctx.stack.dataDir });
  await runArtifactRetention(ctx.stack);

  const tags = await ctx.readTags();

  expect(tags).toHaveLength(1);
});
