import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { systemClock } from '@zgeoff/std';
import { stopPid } from '../../../platform/process/read-stat-fields';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { createTestVmRuntime } from '../../../test-utils/vm/create-test-vm-runtime';
import { startStubFirecracker } from '../../../test-utils/vm/start-stub-firecracker';
import { readGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { probeProcessAlive } from '../../../vm/backends/firecracker/start-firecracker';
import { startUffdHandler } from '../../../vm/backends/firecracker/start-uffd-handler';
import { buildSnapshotPaths } from '../../../vm/storage/build-imp-paths';
import { buildVmId } from '../../drivers/vm/vm-handle';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { SLEEP_KIND } from './sleep-params';

function setupTest(options: Parameters<typeof createTestVmRuntime>[0] = {}) {
  return createTestVmRuntime(options);
}

test('#sleepVM leaves cgroup limits alone when another process shares the live VM cgroup', async () => {
  const stub = buildStubCpuCgroups();
  const ctx = setupTest({ cgroups: { ...stub.cgroups, probeExclusive: () => false } });
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runtime = ctx.createRuntime(buildStubJails().jails, {});

  await expect(
    runtime.sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrow('does not exclusively own');

  expect(stub.calls).toStrictEqual([]);
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM sets the cgroup up once, and forgets it once the sleep fails', async () => {
  const ctx = setupTest({
    runner: () => ({
      checkMemory: () => {
        throw new Error('the page handler is gone');
      },
    }),
  });

  const handle = ctx.writeGroup('vm', 'v_one', 4242, 900_000);
  const sleeping = ctx.runtime.sleepVM(handle, { ...ctx.placement, target: ctx.findPaths('vm') });

  await expect(sleeping).rejects.toThrow('the page handler is gone');

  expect(ctx.cgroupCalls).toStrictEqual(['set up v_one', 'forget v_one']);
});

test('#sleepVM refuses a VM with no process before it sets a cgroup up or stores an operation', async () => {
  const ctx = setupTest();
  const handle = ctx.writeGroup('vm', 'v_one', null, 900_000);
  const sleeping = ctx.runtime.sleepVM(handle, { ...ctx.placement, target: ctx.findPaths('vm') });

  await expect(sleeping).rejects.toThrow('VM v_one has no firecracker process');

  expect({
    sleeps: await ctx.operations.readOperationsOfKind(SLEEP_KIND),
    cgroups: ctx.cgroupCalls,
  }).toStrictEqual({ sleeps: [], cgroups: [] });
});

test('#sleepVM names the process of a VM that its undo could not read', async () => {
  const ctx = setupTest({
    runner: () => ({ readVmState: () => Promise.reject(new Error('the API socket is stuck')) }),
  });

  const handle = ctx.writeGroup('vm', 'v_one', 4242, 900_000);
  const sleeping = ctx.runtime.sleepVM(handle, { ...ctx.placement, target: ctx.findPaths('vm') });

  await expect(sleeping).rejects.toMatchObject({ name: 'VmSurvivedError', pid: 4242 });
});

test('#sleepVM rechecks cgroup ownership after preparing the live VM', async () => {
  const stub = buildStubCpuCgroups();
  let isShared = false;

  const ctx = setupTest({
    cgroups: {
      ...stub.cgroups,
      setup: (impID, cpu, memoryMib) => {
        isShared = true;

        return stub.cgroups.setup(impID, cpu, memoryMib);
      },
      probeExclusive: () => !isShared,
    },
  });

  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runtime = ctx.createRuntime(buildStubJails().jails, {});

  await expect(
    runtime.sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
    }),
  ).rejects.toThrow();

  expect(ctx.limits).toStrictEqual([]);
});

test('#sleepVM resumes a VM whose pause fails and leaves it running, its limit back and never sized again', async () => {
  const sized: string[] = [];

  const ctx = setupTest({
    wake: {
      limitGuestMemory: (impID) => {
        sized.push(impID);

        return Promise.resolve();
      },
    },
  });

  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm {"state":"Paused"}'],
    isLoggingBodies: true,
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    'GET /',
    'PATCH /vm {"state":"Resumed"}',
    'GET /',
  ]);

  expect({ limits: ctx.limits, sized }).toStrictEqual({
    limits: ['lifted', 'memory lifted', 'applied'],
    sized: [],
  });

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM kills a VM whose pause and resume both fail', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  await expect(
    ctx
      .createRuntime(buildStubJails().jails, {})
      .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrow('refused PATCH /vm');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
});

test('#sleepVM writes only the pages a woken VM dirtied, over a copy of the memory file it woke from', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aBc', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVM takes a full snapshot of a VM that does not track its dirty pages, though a memory file is there to copy', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: false },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVM takes a full snapshot of a VM that does not track its dirty pages', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [], isTrackingDirtyPages: false },
  });

  await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);
});

test('#sleepVM takes a full snapshot of a woken VM whose memory file cannot be copied', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(timings).toContainKey('copyBaseFailed');
});

test('#sleepVM removes the memory file a woken VM woke from when its snapshot fails, and leaves the VM running', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PUT /snapshot/create'],
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');

  expect(existsSync(paths.memFile)).toBeFalse();
  expect(existsSync(paths.memFile)).toBeFalse();
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVM removes the memory file a VM woke from when a full snapshot fails after its machine config did not answer', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['GET /machine-config', 'PUT /snapshot/create'],
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  await expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');

  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(existsSync(paths.memFile)).toBeFalse();
});

test('#sleepVM writes the blocks a woken 2M VM holds over a copy of the file its page handler serves', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: baseMem,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: {
      pages: 'ABC',
      dirtyPages: [],
      isTrackingDirtyPages: false,
      hugePages: '2M',
      presentPages: [1],
    },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}","mem_file_path":"${paths.memFile}","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVM writes the blocks a cold-booted 2M VM holds over an empty memory file', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: {
      pages: 'AB',
      dirtyPages: [],
      isTrackingDirtyPages: false,
      hugePages: '2M',
      presentPages: [0],
    },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths });

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'A'.repeat(4096)}${'\0'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Diff"');
  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVM refuses a 2M VM whose page handler is gone and leaves it running', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    memory: { pages: 'AB', dirtyPages: [], isTrackingDirtyPages: false, hugePages: '2M' },
  });

  writeFileSync(paths.uffdPidFile, '999999999\n');

  await expect(
    ctx
      .createRuntime(buildStubJails().jails, {})
      .sleepVM(ctx.writeLiveGroup('vm', vm.pid), { ...ctx.placement, target: paths }),
  ).rejects.toThrowWithMessage(Error, 'its page handler is gone, so its memory cannot be read');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
  expect(existsSync(paths.memFile)).toBeFalse();
  expect(ctx.limits).toStrictEqual([]);
  expect(existsSync(ctx.logPath)).toBeFalse();
});

test('#sleepVM times the pause from the end of a base preparation that reports no marks', async () => {
  const stubRunner = buildStubVmm().startGeneration();

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      createMemoryFiles: async (paths, target) => {
        const plan = await stubRunner.createMemoryFiles(paths, target);

        const endsAtMs = performance.now() + 60;

        while (performance.now() < endsAtMs) {
          // the work of a base preparation that marks nothing
        }

        return plan;
      },
    }),
  });

  const paths = ctx.createImpDir('vm');

  const booted = await ctx.runtime.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  const timings = await ctx.runtime.sleepVM(booted.handle, { ...ctx.placement, target: paths });

  expect(timings['pause']).toBeGreaterThanOrEqual(50);
});

test('#sleepVM reports the marks of its work in the order it ran', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const baseMem = join(paths.directory, 'base-mem');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(baseMem, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await ctx
    .createRuntime(buildStubJails().jails, {})
    .sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
      ...ctx.placement,
      target: paths,
      base: { artifactId: 'sl-0', storageKey: baseMem },
    });

  const marks = Object.keys(timings);

  expect({ first: marks.slice(0, 4), last: marks.at(-1) }).toStrictEqual({
    first: ['copyBase', 'pause', 'snapshot', 'kill'],
    last: 'flush',
  });
});

test('#sleepVM keeps the sockets of a VM that survives its stop, and resumes nothing', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const slot = buildSnapshotPaths(join(paths.directory, 'watchdog'));
  const stub = buildStubJails();

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const sleeping = ctx.createRuntime(stub.jails, {}).sleepVM(ctx.writeLiveGroup('vm', vm.pid), {
    ...ctx.placement,
    target: slot,
  });

  const failure = await sleeping.catch((error: unknown) => error);

  expect(failure).toBeInstanceOf(VmSurvivedError);
  expect(failure).toMatchObject({ vmId: `v_${String(vm.pid)}` });

  expect({
    isApiSocketKept: existsSync(paths.apiSocket),
    vmId: readGroupRecord(paths)?.vmId,
    resumes: readFileSync(ctx.logPath, 'utf8')
      .split('\n')
      .filter((line) => line.includes('Resumed')),
  }).toStrictEqual({
    isApiSocketKept: true,
    vmId: `v_${String(vm.pid)}`,
    resumes: [],
  });
});
