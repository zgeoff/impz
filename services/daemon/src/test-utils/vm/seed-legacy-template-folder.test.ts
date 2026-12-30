import { expect, mock, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { readBootTemplates } from '../../vm/storage/artifacts/read-boot-templates';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { createBootTemplates } from '../../vm/templates/boot-templates';
import { captureImpdLogs } from '../platform/capture-impd-logs';
import { buildMockHostIdentity } from './build-mock-host-identity';
import { buildStubTemplateVm } from './build-stub-template-vm';
import { createTestArtifacts } from './create-test-artifacts';
import { seedLegacyTemplateFolder } from './seed-legacy-template-folder';

async function setupTest() {
  captureImpdLogs();

  const stack = await createTestArtifacts();

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
    reserveBytes: null,
  });

  const store = createBootTemplates({
    run: runCommand,
    now: Date.now,
    dataDir: stack.dataDir,
    db: stack.db,
    artifacts: stack.artifacts,
    storage: stack.storage,
    gate: stack.gate,
    identity: buildMockHostIdentity(),
    firecrackerBin: 'firecracker',
    kernelPath: 'vmlinux',
    minGuestUptimeMs: 1500,
    bootReservePercent: 50,
    ramBudgetMib: 8192,
    buildVm: buildStubTemplateVm(diskBudget).buildVm,
    probeBuildGone: () => false,
    removeBuildJail: () => Promise.resolve(),
    lockMemory: mock(() => Promise.resolve({ errno: 12 })),
    taps: {
      setupTap: mock(() => Promise.resolve()),
      removeTap: mock(() => Promise.resolve()),
      readMac: () => null,
    },
    jail: null,
    cgroups: {
      isEnforced: false,
      probeExclusive: () => false,
      setup: mock(() => null),
      remove: mock(() => Promise.resolve()),
    },
    admission: {
      observeSurvivor: () => {},
      observeLaunch: () => {},
      admit: mock(() => Promise.resolve()),
      release: mock(() => {}),
    },
    diskBudget,
  });

  return { stack, store };
}

test('it moves the files of a built template to its key folder and removes the artifact', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const directory = await seedLegacyTemplateFolder(ctx.stack, built.key);
  const tagged = await readBootTemplates(ctx.stack.db);

  const meta: unknown = JSON.parse(readFileSync(join(directory, 'meta.json'), 'utf8'));

  expect({
    mem: readFileSync(join(directory, 'mem'), 'utf8'),
    meta,
    tagged,
    isArtifactThere: existsSync(built.memFile),
  }).toStrictEqual({
    mem: 'mem',
    meta: expect.objectContaining({ buildId: built.buildId, memoryMib: 512 }),
    tagged: [],
    isArtifactThere: false,
  });
});

test('it leaves out the meta.json when asked', async () => {
  const ctx = await setupTest();
  const built = await ctx.store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const directory = await seedLegacyTemplateFolder(ctx.stack, built.key, { isMetaWritten: false });

  expect(existsSync(join(directory, 'meta.json'))).toBeFalse();
});
