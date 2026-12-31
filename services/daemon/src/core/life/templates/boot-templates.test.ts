import { expect, mock, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createStubGovernedHost } from '../../../test-utils/imp-ops/create-stub-governed-host';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildMockHostIdentity } from '../../../test-utils/vm/build-mock-host-identity';
import { buildStubTemplateVm } from '../../../test-utils/vm/build-stub-template-vm';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { runArtifactRetention } from '../../../test-utils/vm/run-artifact-retention';
import { buildTemplateKey } from '../../../vm/backends/firecracker/build-template-key';
import { TEMPLATE_WORK } from '../../../vm/backends/firecracker/list-template-work';
import type { MemoryLockResult } from '../../../vm/host/create-memory-lock';
import { VmSurvivedError } from '../../../vm/imps-contract/vm-survived-error';
import { readBootTemplates } from '../../../vm/storage/artifacts/read-boot-templates';
import { createDiskBudget } from '../../../vm/storage/disk-budget';
import { createRamGovernor } from '../../host-memory/ram-governor';
import { createBootTemplates } from './boot-templates';
import type { BootTemplateDeps } from './boot-templates';
import { buildTemplateTag } from './build-template-tag';

async function setupTest() {
  const stack = await createTestArtifacts();

  const dataDir = stack.dataDir;
  const logs = captureImpdLogs();
  const clock = { durationMs: Date.UTC(2026, 0, 1) };

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
    reserveBytes: null,
  });

  const vm = buildStubTemplateVm(diskBudget);

  const deps = {
    dataDir,
    db: stack.db,
    artifacts: stack.artifacts,
    storage: stack.storage,
    buildKey: buildTemplateKey,
    work: TEMPLATE_WORK,
    ramBudgetMib: 8192,
    buildVm: vm.buildVm,
    probeBuildGone: () => true,
    removeBuildJail: () => Promise.resolve(),
    lockMemory: mock(() => Promise.resolve({ lock: { lockedBytes: 0, release: () => {} } })),
    cgroups: { isEnforced: true, probeExclusive: () => true },
    admission: {
      observeSurvivor: () => {},
      admit: mock(() => Promise.resolve()),
      release: mock(() => {}),
    },
    diskBudget,
    now: () => clock.durationMs,
  } satisfies Omit<BootTemplateDeps, 'identity' | 'bootReservePercent'>;

  return {
    dataDir,
    stack,
    deps,
    diskBudget,
    vm,
    logs,
    advance: (durationMs: number) => {
      clock.durationMs += durationMs;
    },
  };
}

test.each([
  { hugePages: 'None', pages: 'host' },
  { hugePages: '2M', pages: 'huge' },
  { hugePages: 'Transparent', pages: 'transparent' },
] as const)(
  '#buildTemplate asks the driver for $pages pages for a $hugePages shape, and records them in its files',
  async (row) => {
    const ctx = await setupTest();

    const store = createBootTemplates({
      ...ctx.deps,
      identity: buildMockHostIdentity(),
      bootReservePercent: 50,
    });

    const files = await store.buildTemplate({
      vcpus: 1,
      memoryMib: 512,
      hugePages: row.hugePages,
    });

    expect({
      asked: ctx.vm.builds.map((plan) => plan.pages),
      recorded: files.hugePages,
    }).toStrictEqual({ asked: [row.pages], recorded: row.hugePages });
  },
);

test('#buildTemplate counts its boot reserve alone until its VM holds memory', async () => {
  const ctx = await setupTest();

  const host = createStubGovernedHost({ budgetMib: 4096, ids: [], awake: [] });
  const governor = createRamGovernor(host.deps);
  const counted: number[][] = [];

  governor.rebuild([]);

  const readUsageThenBuild: BootTemplateDeps['buildVm'] = async (plan) => {
    const usage = await governor.readUsage();

    counted.push([usage.usedMib, usage.reservedMib]);

    await ctx.deps.buildVm(plan);
  };

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    admission: governor,
    buildVm: readUsageThenBuild,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  expect(counted).toStrictEqual([[0, 256]]);
});

test('#requestTemplate answers no 4 KiB template for a 2M shape', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512, hugePages: '2M' });

  expect(requested).toBeNull();
});

test('#requestTemplate answers null and starts no build on the first miss of a shape', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const found = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  await store.stop();

  expect(found).toBeNull();
  expect(ctx.vm.builds).toStrictEqual([]);
});

test('#requestTemplate starts one build on the second miss of a shape, shared by the misses after it', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  expect(ctx.vm.builds).toHaveLength(1);
});

test('#requestTemplate answers the template a build made', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(requested).toStrictEqual(files);
});

test('#readReadyCount counts each template a build left ready', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await store.buildTemplate({ vcpus: 2, memoryMib: 1024 });

  const readyCount = await store.readReadyCount();

  expect(readyCount).toBe(2);
});

test('#readReadyCount counts no template before any build', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const readyCount = await store.readReadyCount();

  expect(readyCount).toBe(0);
});

test('#readReadyCount leaves out a template whose memory file is gone', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const broken = await store.buildTemplate({ vcpus: 2, memoryMib: 1024 });

  rmSync(broken.memFile);

  const readyCount = await store.readReadyCount();

  expect(readyCount).toBe(1);
});

test('#buildTemplate names the template by its key', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  expect(files.key).toBe(buildTemplateKey(identity, { vcpus: 1, memoryMib: 512 }));
});

test('#buildTemplate takes free RAM only, for its boot reserve of its memory', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const [build] = ctx.vm.builds;

  expect(build?.vmID).toStartWith('v_');

  expect(ctx.deps.admission.admit).toHaveBeenCalledExactlyOnceWith({
    vmId: build?.vmID,
    id: `template-${files.key.slice(0, 12)}`,
    name: null,
    reserveMib: 256,
    memoryMib: 512,
    maySleepImps: false,
    isBackground: true,
    hugePagesMib: 0,
  });
});

test('#buildTemplate admits a 2M template against the huge page pool for all its memory', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512, hugePages: '2M' });

  const [build] = ctx.vm.builds;

  expect(build?.vmID).toStartWith('v_');

  expect(ctx.deps.admission.admit).toHaveBeenCalledExactlyOnceWith({
    vmId: build?.vmID,
    id: `template-${files.key.slice(0, 12)}`,
    name: null,
    reserveMib: 256,
    memoryMib: 512,
    maySleepImps: false,
    isBackground: true,
    hugePagesMib: 512,
  });
});

test('#buildTemplate gives back the RAM it took once the build is done', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const [plan] = ctx.vm.builds;

  expect(ctx.deps.admission.release).toHaveBeenCalledExactlyOnceWith(plan?.vmID);
  expect(ctx.deps.admission.release).toHaveBeenCalledAfter(ctx.deps.admission.admit);
});

test('#buildTemplate holds disk room for its whole memory through the build only', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const after = await ctx.diskBudget.readStatus();

  expect(ctx.vm.pendingAtBuild).toStrictEqual([512 * 1024 ** 2]);
  expect(after.pendingBytes).toBe(0);
});

test('#buildTemplate leaves the template in its artifact and no work folder behind', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  expect({
    work: readdirSync(join(ctx.dataDir, 'templates')),
    stored: ctx.stack.readStoredKeys(),
  }).toStrictEqual({ work: [], stored: [files.artifactId] });
});

test('#buildTemplate returns the drive and the placeholder a restore reopens', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  expect(files).toMatchObject({
    systemDrivePath: identity.systemDrivePath,
    placeholderPath: join(ctx.dataDir, 'templates', 'placeholder.ext4'),
  });
});

test('#buildTemplate leaves no template behind a failed build', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm: () => Promise.reject(new Error('no agent')),
  });

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(Error, 'no agent');

  expect(readdirSync(join(ctx.dataDir, 'templates'))).toStrictEqual([]);
});

test('#requestTemplate starts no build while a failed build backs off', async () => {
  const ctx = await setupTest();

  const buildVm = mock(() => Promise.reject(new Error('no agent')));

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm,
  });

  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  expect(buildVm).toHaveBeenCalledOnce();
});

test('#buildTemplate refuses a shape while its failed build backs off', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm: () => Promise.reject(new Error('no agent')),
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(
    Error,
    'boot template builds of this shape back off; try again later',
  );
});

test('#requestTemplate builds again once the backoff after a failed build has passed', async () => {
  const ctx = await setupTest();

  const buildVm = mock(() => Promise.reject(new Error('no agent')));

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm,
  });

  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  ctx.advance(60_000);

  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  expect(buildVm).toHaveBeenCalledTimes(2);
});

test('#buildTemplate turns a key off at its third failed build', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm: () => Promise.reject(new Error('no agent')),
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(60_000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(120_000);

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(Error, 'no agent');

  expect(ctx.logs.at(-1)).toInclude('build failed (off until impd restarts): no agent');
});

test('#buildTemplate refuses a key that is off however long it waits', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm: () => Promise.reject(new Error('no agent')),
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(60_000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(120_000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(3_600_000);

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(
    Error,
    'boot templates of this shape are off until impd restarts',
  );
});

test('#requestTemplate starts no build for a key that is off', async () => {
  const ctx = await setupTest();

  const buildVm = mock(() => Promise.reject(new Error('no agent')));

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(60_000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(120_000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

  ctx.advance(3_600_000);

  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.requestTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  expect(buildVm).toHaveBeenCalledTimes(3);
});

test('#buildTemplate releases a surviving build by VM ID once exit is proved and builds again', async () => {
  const ctx = await setupTest();

  const released: string[] = [];
  const launched: string[] = [];
  const proof: string[] = [];
  let isGone = false;

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    buildVm: (plan) => {
      launched.push(plan.vmID);

      return launched.length === 1
        ? Promise.reject(new VmSurvivedError(123, 'VM survived', plan.vmID))
        : ctx.deps.buildVm(plan);
    },
    probeBuildGone: (vmID: string) => {
      proof.push(vmID);

      return isGone;
    },
    admission: {
      ...ctx.deps.admission,
      release: (vmID) => {
        released.push(vmID);
      },
    },
  });

  const first = { vcpus: 1, memoryMib: 512 };
  const second = { vcpus: 2, memoryMib: 512 };

  await expect(store.buildTemplate(first)).rejects.toThrow('VM survived');
  await expect(store.buildTemplate(second)).rejects.toThrow('VM survived');

  ctx.advance(60_000);

  isGone = true;

  const files = await store.buildTemplate(second);

  const [survivor] = launched;

  invariant(survivor !== undefined && survivor !== '');

  expect({ proof, released, exists: existsSync(files.memFile) }).toStrictEqual({
    proof: [survivor, survivor],
    released: launched,
    exists: true,
  });
});

test('#buildTemplate reacquires an unjailed survivor after restart before cleaning up its work', async () => {
  const ctx = await setupTest();

  const attempted: { readonly vmID: string; readonly work: string }[] = [];
  const released: string[] = [];
  let isGone = false;

  const deps: BootTemplateDeps = {
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    cgroups: { ...ctx.deps.cgroups, isEnforced: false },
    buildVm: (plan) => {
      attempted.push({ vmID: plan.vmID, work: dirname(plan.folder) });

      return attempted.length === 1
        ? Promise.reject(new VmSurvivedError(123, 'VM survived', plan.vmID))
        : ctx.deps.buildVm(plan);
    },
    probeBuildGone: () => isGone,
    admission: {
      ...ctx.deps.admission,
      release: (vmID) => {
        released.push(vmID);
      },
    },
  };

  await expect(
    createBootTemplates(deps).buildTemplate({ vcpus: 1, memoryMib: 512 }),
  ).rejects.toThrow('VM survived');

  const [survivor] = attempted;

  invariant(survivor);

  const restarted = createBootTemplates(deps);

  await restarted.removeStale();

  const kept = existsSync(survivor.work);

  await expect(restarted.buildTemplate({ vcpus: 2, memoryMib: 512 })).rejects.toThrow(
    'VM survived',
  );

  const retained = attempted.length;
  const releasedWhileAlive = [...released];

  ctx.advance(60_000);

  isGone = true;

  const files = await restarted.buildTemplate({ vcpus: 2, memoryMib: 512 });

  expect({
    kept,
    retained,
    releasedWhileAlive,
    released: released[0],
    removed: !existsSync(survivor.work),
    rebuilt: existsSync(files.memFile),
  }).toStrictEqual({
    kept: true,
    retained: 1,
    releasedWhileAlive: [],
    released: survivor.vmID,
    removed: true,
    rebuilt: true,
  });
});

test('#buildTemplate leaves an occupied build cgroup alone before asking for a grant', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    cgroups: { ...ctx.deps.cgroups, probeExclusive: () => false },
  });

  await expect(store.buildTemplate({ vcpus: 1, memoryMib: 512 })).rejects.toThrow(
    'cgroup still has a process',
  );

  expect(ctx.deps.admission.admit).not.toHaveBeenCalled();
  expect(ctx.vm.builds).toStrictEqual([]);
});

test('#buildTemplate refuses a build the RAM turns away with the admission error', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    admission: {
      observeSurvivor: () => {},
      admit: () => Promise.reject(new Error('no room: ram')),
      release: () => {},
    },
  });

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(Error, 'no room: ram');
});

test('#buildTemplate refuses a build the disk has no room for', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    diskBudget: createDiskBudget({
      storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 3 }) },
      reserveBytes: null,
    }),
  });

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(
    Error,
    /^not enough free disk: 1\.0 GiB free, 0\.5 GiB wanted, /u,
  );
});

test('#buildTemplate backs off a minute after a refused build', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    admission: {
      observeSurvivor: () => {},
      admit: () => Promise.reject(new Error('no room: ram')),
      release: () => {},
    },
  });

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(Error, 'no room: ram');

  expect(ctx.logs.at(-1)).toInclude('build refused (next try in 60s): no room: ram');
});

test('#buildTemplate gives back the admission of a refused build and leaves no work directory', async () => {
  const ctx = await setupTest();

  const release = mock(() => {});

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    admission: {
      observeSurvivor: () => {},
      admit: () => Promise.reject(new Error('no room: ram')),
      release,
    },
  });

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(Error, 'no room: ram');

  expect(release).toHaveBeenCalledOnce();
  expect(existsSync(join(ctx.dataDir, 'templates'))).toBeFalse();
});

test('#buildTemplate counts no refused build as a failure', async () => {
  const ctx = await setupTest();

  const admit = mock(() => Promise.resolve())
    .mockImplementationOnce(() => Promise.reject(new Error('no room: ram')))
    .mockImplementationOnce(() => Promise.reject(new Error('no room: ram')))
    .mockImplementationOnce(() => Promise.reject(new Error('no room: ram')))
    .mockImplementationOnce(() => Promise.reject(new Error('no room: ram')));

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
    admission: { observeSurvivor: () => {}, admit, release: () => {} },
  });

  for (let count = 0; count < 4; count += 1) {
    await store.buildTemplate({ vcpus: 1, memoryMib: 512 }).catch(() => null);

    ctx.advance(60_000);
  }

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  expect(existsSync(files.memFile)).toBeTrue();
});

test('#reportFailure keeps a template whose restore failed in the imp', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(files, { fault: null, restoredBefore: 0 });

  expect(existsSync(files.memFile)).toBeTrue();
});

test('#reportFailure removes a template whose restore failed in the template', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });

  await runArtifactRetention(ctx.stack);

  expect(existsSync(files.memFile)).toBeFalse();
});

test('#reportFailure keeps a template whose agent timed out while another restore of it succeeded', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const restoredBefore = store.countRestored(files);

  store.reportRestored(files);

  await store.reportFailure(files, { fault: 'agent', restoredBefore });

  expect(existsSync(files.memFile)).toBeTrue();
});

test('#reportFailure removes a template whose agent timed out with no restore of it succeeding', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  store.reportRestored(files);

  const restoredBefore = store.countRestored(files);

  await store.reportFailure(files, { fault: 'agent', restoredBefore });

  await runArtifactRetention(ctx.stack);

  expect(existsSync(files.memFile)).toBeFalse();
});

test('#reportFailure removes a template whose load failed, though another restore of it succeeded', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const restoredBefore = store.countRestored(files);

  store.reportRestored(files);

  await store.reportFailure(files, { fault: 'load', restoredBefore });

  await runArtifactRetention(ctx.stack);

  expect(existsSync(files.memFile)).toBeFalse();
});

test('#reportFailure for an older build leaves the rebuilt template', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const first = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(first, { fault: 'load', restoredBefore: 0 });

  const rebuilt = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(first, { fault: 'load', restoredBefore: 0 });

  expect(existsSync(rebuilt.memFile)).toBeTrue();
});

test('#reportFailure turns a key off at its third template fault in a row', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (let count = 0; count < 2; count += 1) {
    const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

    await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });
  }

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });

  expect(ctx.logs.at(-1)).toInclude('off until impd restarts: 3 restores failed');
});

test('#buildTemplate refuses a key its restore faults turned off', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (let count = 0; count < 3; count += 1) {
    const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

    await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });
  }

  const building = store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await expect(building).rejects.toThrowWithMessage(
    Error,
    'boot templates of this shape are off until impd restarts',
  );
});

test('#reportFailure counts no fault in the imp toward turning the key off', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (let count = 0; count < 2; count += 1) {
    const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

    await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });
  }

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  for (let count = 0; count < 5; count += 1) {
    await store.reportFailure(files, { fault: null, restoredBefore: 0 });
  }

  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(requested).toStrictEqual(files);
});

test('#reportRestored starts the count of template faults again', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (let count = 0; count < 2; count += 1) {
    const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

    await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });
  }

  const restored = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  store.reportRestored(restored);

  await store.reportFailure(restored, { fault: 'load', restoredBefore: 0 });

  const rebuilt = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(rebuilt, { fault: 'load', restoredBefore: 0 });

  expect(ctx.logs.join('\n')).not.toInclude('restores failed');
});

test('#reportFailure counts no failure for a template evicted before it', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (let count = 0; count < 3; count += 1) {
    const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

    await ctx.stack.artifacts.releaseArtifact(files.artifactId, {
      tag: buildTemplateTag(files.key),
    });

    await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });
  }

  const rebuilt = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(requested).toStrictEqual(rebuilt);
});

test('#buildTemplate removes the least recently used template past four', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  for (const memoryMib of [256, 512, 768, 1024]) {
    await store.buildTemplate({ vcpus: 1, memoryMib });

    ctx.advance(1000);
  }

  await store.requestTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.advance(1000);

  await store.buildTemplate({ vcpus: 2, memoryMib: 256 });

  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(requested).toBeNull();

  const requested2 = await store.requestTemplate({ vcpus: 1, memoryMib: 256 });

  expect(requested2).not.toBeNull();

  const requested3 = await store.requestTemplate({ vcpus: 1, memoryMib: 768 });

  expect(requested3).not.toBeNull();

  const requested4 = await store.requestTemplate({ vcpus: 1, memoryMib: 1024 });

  expect(requested4).not.toBeNull();
});

test('#buildTemplate logs the template it removes as least recently used', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const oldest = await store.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.advance(1000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  ctx.advance(1000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 768 });

  ctx.advance(1000);

  await store.buildTemplate({ vcpus: 1, memoryMib: 1024 });

  ctx.advance(1000);

  const lines = captureImpdLogs();

  await store.buildTemplate({ vcpus: 2, memoryMib: 256 });

  expect(lines).toContain(
    `INFO impd.boot removed boot template ${oldest.key.slice(0, 12)}: least recently used`,
  );
});

test('#removeStale removes the templates of another host identity', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const old = createBootTemplates({
    ...ctx.deps,
    identity: { ...identity, systemDrive: 'd0', systemDrivePath: '/data/system/drives/d0' },
    bootReservePercent: 50,
  });

  const stale = await old.buildTemplate({ vcpus: 1, memoryMib: 512 });
  const removed = await store.removeStale();

  expect(removed).toStrictEqual([stale.key]);
});

test('#removeStale removes what a cut-short build left', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  mkdirSync(join(ctx.dataDir, 'templates', '.build-cut-short'));

  await store.removeStale();

  expect(existsSync(join(ctx.dataDir, 'templates', '.build-cut-short'))).toBeFalse();
});

test('#removeStale keeps a current template and drops the tag of another host identity', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const current = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const old = createBootTemplates({
    ...ctx.deps,
    identity: { ...identity, systemDrive: 'd0', systemDrivePath: '/data/system/drives/d0' },
    bootReservePercent: 50,
  });

  await old.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await store.removeStale();

  const tagged = await readBootTemplates(ctx.stack.db);

  expect(tagged.map((template) => template.key)).toStrictEqual([current.key]);
  expect(readdirSync(join(ctx.dataDir, 'templates'))).toStrictEqual([]);
});

test('#removeStale answers no keys before any template exists', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const removed = await store.removeStale();

  expect(removed).toStrictEqual([]);
});

test('#listDrivePaths lists the system drive of every template', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity({ systemDrivePath: '/data/system/drives/d1' });

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const old = createBootTemplates({
    ...ctx.deps,
    identity: { ...identity, systemDrive: 'd0', systemDrivePath: '/data/system/drives/d0' },
    bootReservePercent: 50,
  });

  await old.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const drivePaths = await store.listDrivePaths();

  expect(drivePaths).toIncludeSameMembers(['/data/system/drives/d1', '/data/system/drives/d0']);
});

test('#listDrivePaths drops the drive of a stale template once it is removed', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity({ systemDrivePath: '/data/system/drives/d1' });

  const store = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  const old = createBootTemplates({
    ...ctx.deps,
    identity: { ...identity, systemDrive: 'd0', systemDrivePath: '/data/system/drives/d0' },
    bootReservePercent: 50,
  });

  await old.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await store.removeStale();

  const drivePaths = await store.listDrivePaths();

  expect(drivePaths).toStrictEqual(['/data/system/drives/d1']);
});

test('#buildTemplate locks the memory file of the template it built', async () => {
  const ctx = await setupTest();

  const lockMemory = mock(() =>
    Promise.resolve({ lock: { lockedBytes: 3 * 1024 * 1024, release: () => {} } }),
  );

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.stop();

  expect(lockMemory).toHaveBeenCalledExactlyOnceWith(files.memFile, expect.any(Function));
});

test('#buildTemplate locks a rebuilt template apart from the lock its removed build left', async () => {
  const ctx = await setupTest();

  const pending = Promise.withResolvers<MemoryLockResult>();
  const lockMemory = mock(() => pending.promise);

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const removed = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(removed, { fault: 'load', restoredBefore: 0 });

  const rebuilt = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  pending.resolve({ errno: 12 });

  await store.stop();

  expect(lockMemory).toHaveBeenCalledTimes(2);
  expect(lockMemory).toHaveBeenLastCalledWith(rebuilt.memFile, expect.any(Function));
});

test('#stop starts no lock of a kept template after it is called', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const earlier = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  await earlier.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await earlier.buildTemplate({ vcpus: 2, memoryMib: 512 });
  await earlier.stop();

  const first = Promise.withResolvers<MemoryLockResult>();
  const lockMemory = mock(() => first.promise);

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory,
    identity,
    bootReservePercent: 50,
  });

  const keeping = store.lockKept();

  await waitFor(() => {
    expect(lockMemory).toHaveBeenCalledOnce();
  });

  const stopping = store.stop();

  first.resolve({ errno: 12 });

  await stopping;
  await keeping;

  expect(lockMemory).toHaveBeenCalledOnce();
});

test('#readLockedMib sums the locked memory of every template, in whole MiB', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory: mock(() =>
      Promise.resolve({ lock: { lockedBytes: 1_500_000, release: () => {} } }),
    ),
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await store.buildTemplate({ vcpus: 2, memoryMib: 512 });
  await store.lockKept();

  expect(store.readLockedMib()).toBe(3);
});

test('#reportFailure releases the lock of the template it removes', async () => {
  const ctx = await setupTest();

  const release = mock(() => {});

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory: mock(() => Promise.resolve({ lock: { lockedBytes: 4096, release } })),
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.lockKept();
  await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });

  expect(release).toHaveBeenCalledOnce();
  expect(store.readLockedMib()).toBe(0);
});

test('#reportFailure releases a lock that finishes after it removed the template', async () => {
  const ctx = await setupTest();

  const release = mock(() => {});
  const pending = Promise.withResolvers<{ lock: { lockedBytes: number; release: () => void } }>();

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory: mock(() => pending.promise),
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await store.reportFailure(files, { fault: 'load', restoredBefore: 0 });

  pending.resolve({ lock: { lockedBytes: 4096, release } });

  await store.stop();

  expect(release).toHaveBeenCalledOnce();
});

test('#lockKept locks each template that an earlier impd built', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const earlier = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const files = await earlier.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await earlier.stop();

  const lockMemory = mock(() =>
    Promise.resolve({ lock: { lockedBytes: 4096, release: () => {} } }),
  );

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory,
    identity,
    bootReservePercent: 50,
  });

  await store.lockKept();

  expect(lockMemory).toHaveBeenCalledExactlyOnceWith(files.memFile, expect.any(Function));
});

test('#lockKept leaves a template unlocked and restorable when its lock fails', async () => {
  const ctx = await setupTest();

  const identity = buildMockHostIdentity();

  const earlier = createBootTemplates({
    ...ctx.deps,
    identity,
    bootReservePercent: 50,
  });

  const files = await earlier.buildTemplate({ vcpus: 1, memoryMib: 512 });

  await earlier.stop();

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory: mock(() => Promise.resolve({ errno: 12 })),
    identity,
    bootReservePercent: 50,
  });

  await store.lockKept();

  expect(ctx.logs.at(-1)).toInclude('memory not locked (errno 12)');
  expect(store.readLockedMib()).toBe(0);

  const requested = await store.requestTemplate({ vcpus: 1, memoryMib: 512 });

  expect(requested).toStrictEqual(files);
});

test('#stop releases the lock of every template', async () => {
  const ctx = await setupTest();

  const release = mock(() => {});

  const store = createBootTemplates({
    ...ctx.deps,
    lockMemory: mock(() => Promise.resolve({ lock: { lockedBytes: 4096, release } })),
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  await store.buildTemplate({ vcpus: 1, memoryMib: 512 });
  await store.stop();

  expect(release).toHaveBeenCalledOnce();
  expect(store.readLockedMib()).toBe(0);
});

test('#buildTemplate returns the files of a boot-template artifact that the key tags', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 2, memoryMib: 512 });
  const tagged = await ctx.stack.artifacts.readTagged(buildTemplateTag(files.key));

  expect(tagged).toMatchObject({
    id: files.artifactId,
    kind: 'boot-template',
    origin: null,
    parts: ['vmstate', 'mem'],
    meta: { buildId: files.buildId, vcpus: 2, memoryMib: 512, hugePages: 'None' },
  });

  const mounted = await ctx.stack.storage.openPart(files.artifactId, 'mem');

  expect(files.memFile).toBe(mounted);
});

test('#hold keeps a template that the least-used rule drops until the imp lets go', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const oldest = await store.buildTemplate({ vcpus: 1, memoryMib: 256 });

  ctx.advance(1000);

  const isHeld = await store.hold(oldest, 'imp-a');

  for (const memoryMib of [512, 768, 1024, 1280]) {
    ctx.advance(1000);

    await store.buildTemplate({ vcpus: 1, memoryMib });
  }

  await runArtifactRetention(ctx.stack);

  const whileHeld = existsSync(oldest.memFile);

  await store.release(oldest, 'imp-a');

  await runArtifactRetention(ctx.stack);

  const tagged = await readBootTemplates(ctx.stack.db);

  expect({
    isHeld,
    isTagged: tagged.some((template) => template.key === oldest.key),
    whileHeld,
    afterRelease: existsSync(oldest.memFile),
  }).toStrictEqual({ isHeld: true, isTagged: false, whileHeld: true, afterRelease: false });
});

test('#hold refuses a template that retention already removed', async () => {
  const ctx = await setupTest();

  const store = createBootTemplates({
    ...ctx.deps,
    identity: buildMockHostIdentity(),
    bootReservePercent: 50,
  });

  const files = await store.buildTemplate({ vcpus: 1, memoryMib: 256 });

  await ctx.stack.artifacts.releaseArtifact(files.artifactId, { tag: buildTemplateTag(files.key) });

  await runArtifactRetention(ctx.stack);

  const isHeld = await store.hold(files, 'imp-a');

  expect(isHeld).toBeFalse();
});
