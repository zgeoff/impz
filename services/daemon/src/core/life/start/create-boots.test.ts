import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as setImmediatePromise } from 'node:timers/promises';
import { FRAME_TYPES, PingSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { stopPid } from '../../../platform/process/read-stat-fields';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { createTestVmOperations } from '../../../test-utils/vm/create-test-vm-operations';
import type { TestVmOperations } from '../../../test-utils/vm/create-test-vm-operations';
import { createTestVmRuntime } from '../../../test-utils/vm/create-test-vm-runtime';
import { buildStubFirecrackerArgv } from '../../../test-utils/vm/start-stub-firecracker';
import { startStubFirecrackerApi } from '../../../test-utils/vm/start-stub-firecracker-api';
import { createGroupIndex } from '../../../vm/backends/firecracker/create-group-index';
import { createFirecrackerClient } from '../../../vm/backends/firecracker/firecracker-client';
import { readGroupRecord, writeGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { NoJailCgroupError } from '../../drivers/vm/no-jail-cgroup-error';
import { buildVmId } from '../../drivers/vm/vm-handle';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { BOOT_KIND } from './boot-params';

function setupTest(options: Parameters<typeof createTestVmRuntime>[0] = {}) {
  return createTestVmRuntime(options);
}

test('#bootVM makes the cgroup before the launch, and forgets it once the boot fails', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      launch: () => {
        calls.push(...ctx.cgroupCalls, 'launch');

        return Promise.reject(new Error('the jail is broken'));
      },
    }),
  });

  const booting = ctx.runtime.bootVM(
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

  await expect(booting).rejects.toThrow('the jail is broken');

  expect({ calls, after: ctx.cgroupCalls }).toStrictEqual({
    calls: ['set up vm', 'launch'],
    after: ['set up vm', 'forget vm'],
  });
});

test('it runs boot, sleep and wake as steps in a fixed order', async () => {
  const calls: string[] = [];
  const fake = buildStubVmm();
  const stubRunner = fake.startGeneration();

  const record =
    <Args extends unknown[], Result>(name: string, call: (...args: Args) => Promise<Result>) =>
    (...args: Args): Promise<Result> => {
      calls.push(name);

      return call(...args);
    };

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      launch: record('launch', stubRunner.launch),
      configureBoot: record('configureBoot', stubRunner.configureBoot),
      loadMemory: record('loadMemory', stubRunner.loadMemory),
      resume: record('resume', stubRunner.resume),
      waitForGuest: record('waitForGuest', stubRunner.waitForGuest),
      checkMemory: (paths) => {
        calls.push('checkMemory');
        stubRunner.checkMemory(paths);
      },
      createMemoryFiles: record('createMemoryFiles', stubRunner.createMemoryFiles),
      pause: record('pause', stubRunner.pause),
      writeMemory: record('writeMemory', stubRunner.writeMemory),
      commitMemory: record('commitMemory', stubRunner.commitMemory),
      stopVm: record('stop', stubRunner.stopVm),
      releaseVm: record('release', stubRunner.releaseVm),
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

  await ctx.runtime.sleepVM(booted.handle, { ...ctx.placement, target: paths });
  await ctx.runtime.wakeVM(ctx.buildWake());

  expect(calls).toStrictEqual([
    'launch',
    'configureBoot',
    'resume',
    'waitForGuest',
    'checkMemory',
    'createMemoryFiles',
    'pause',
    'writeMemory',
    'stop',
    'commitMemory',
    'launch',
    'loadMemory',
    'resume',
    'waitForGuest',
  ]);
});

test('#bootVM refuses a jailed boot that can have no cgroup before it stores an operation', async () => {
  const ctx = setupTest({ cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups });

  const booting = ctx.runtime.bootVM(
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

  await expect(booting).rejects.toBeInstanceOf(NoJailCgroupError);

  expect({
    boots: await ctx.operations.readOperationsOfKind(BOOT_KIND),
    cgroups: ctx.cgroupCalls,
  }).toStrictEqual({ boots: [], cgroups: ['set up vm'] });
});

test('#bootVM returns the steps the guest reports for its boot, and forgets its cgroup', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = ctx.createRuntime(buildStubJails({ argv }).jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await waitFor(() => {
    expect(existsSync(paths.apiSocket)).toBeTrue();
  });

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(pid);
  });

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, {
        ok: true,
        version: '0.1.0',
        bootSteps: [
          { name: 'world', ms: 9 },
          { name: 'mount', ms: 35 },
          { name: 'ready', ms: 1 },
        ],
      }),
    );
  });

  const vm = await starting;

  expect(vm.guestSteps).toStrictEqual({ world: 9, mount: 35, ready: 1 });
  expect(ctx.cgroupCalls).toStrictEqual(['set up vm', 'forget vm']);
});

test('#bootVM fails a boot whose Firecracker API refuses every call, and leaves no rejection unhandled', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const unhandled: unknown[] = [];

  const recordUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  process.on('unhandledRejection', recordUnhandled);

  onTestFinished(() => {
    process.off('unhandledRejection', recordUnhandled);
  });

  const apiSocket = join(ctx.directoryPath, 'refusing.sock');

  // the version read waits on its connection until the setup has failed,
  // then fails when the connection drops
  const api = startStubFirecrackerApi(apiSocket, {
    answers: {
      'PUT /boot-source': { status: 400, body: { fault_message: 'Invalid kernel path' } },
    },
    held: ['GET /version'],
  });

  const runner = ctx.createRuntime(buildStubJails({ argv }).jails, {
    createClient: (_, timeouts) => createFirecrackerClient(fetch, apiSocket, timeouts),
  });

  const starting = runner.bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toBeInstanceOf(Error);

  await api.cut();

  // Bun reports an unhandled rejection once the microtask queue drains,
  // so one macrotask turn after the reject is enough to see it
  await setImmediatePromise();

  expect(unhandled).toStrictEqual([]);
});

test('#bootVM returns a handle that names the VM in its group record', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      groups: createGroupIndex(ctx.directoryPath),
    })
    .bootVM(
      {
        vmId: buildVmId(),
        ...ctx.placement,
        arch: 'x86_64',
        kernelPath: '/data/system/vmlinux',
        systemDrivePath: '/data/system/drives/system.squashfs',
        hostname: 'dev',
        vcpus: 1,
        memoryMib: 256,
        maxMemoryMib: 256,
        dns: ['1.1.1.1'],
        isIdentityReset: false,
      },
      ctx.lease,
    );

  await waitFor(() => {
    expect(existsSync(paths.apiSocket)).toBeTrue();
  });

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(pid);
  });

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.1.0' }),
    );
  });

  const vm = await starting;

  expect(vm.handle).toStrictEqual({ vmm: 'firecracker', vmId: expect.stringMatching(/^v_/v) });

  expect(readGroupRecord(paths)).toStrictEqual({
    impId: 'vm',
    vmId: vm.handle.vmId,
    jailUid: 900_000,
    vmm: { pid, startTicks: expect.toBePositive() },
    jailer: { id: 'vm' },
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stage: 'started',
    launchedAtMs: expect.any(Number),
  });
});

test('#bootVM fails a boot whose version read fails before it starts the guest', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['GET /version'],
  });

  const starting = ctx.createRuntime(buildStubJails({ argv }).jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toThrow('boot failed');

  expect(readFileSync(ctx.logPath, 'utf8')).not.toInclude('PUT /actions');
});

test('#bootVM throws the VmSurvivedError that the cleanup of a failed boot finds', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['GET /version'],
    }),
  });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const starting = ctx.createRuntime(stub.jails, {}).bootVM(
    {
      vmId: buildVmId(),
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/data/system/vmlinux',
      systemDrivePath: '/data/system/drives/system.squashfs',
      hostname: 'dev',
      vcpus: 1,
      memoryMib: 256,
      maxMemoryMib: 256,
      dns: ['1.1.1.1'],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await expect(starting).rejects.toBeInstanceOf(VmSurvivedError);
  await expect(starting).rejects.toMatchObject({ vmId: expect.stringMatching(/^v_/u) });
});

test('it reports the VM of a failed boot as recovered once the caller of the boot is gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const jail = { isBusy: true };

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['GET /version'],
    }),
  });

  const runtime = ctx.createRuntime(
    {
      ...stub.jails,
      release: (id) =>
        jail.isBusy ? Promise.reject(new Error('the jail is busy')) : stub.jails.release(id),
    },
    {},
  );

  const booting = runtime.bootVM(
    {
      vmId: 'v_boot',
      ...ctx.placement,
      arch: 'x86_64',
      kernelPath: '/kernel',
      systemDrivePath: '/drive',
      hostname: 'guest',
      vcpus: 1,
      maxMemoryMib: 512,
      dns: [],
      isIdentityReset: false,
    },
    ctx.lease,
  );

  await Promise.allSettled([booting]);

  jail.isBusy = false;

  const [boot] = await ctx.operations.readOperationsOfKind(BOOT_KIND);

  invariant(boot);

  await runtime.runOperation(boot.id);

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: 'v_boot',
      kind: 'boot',
      how: 'lost',
      recovered: true,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('it reports the VM that exited before the boot socket opened', async () => {
  const ctx = setupTest();
  const stub = buildStubJails({ argv: ['/bin/false'] });

  ctx.createImpDir('vm');

  await expect(
    ctx.createRuntime(stub.jails, {}).bootVM(
      {
        vmId: buildVmId(),
        ...ctx.placement,
        arch: 'x86_64',
        kernelPath: '/kernel',
        systemDrivePath: '/drive',
        hostname: 'guest',
        vcpus: 1,
        maxMemoryMib: 512,
        dns: [],
        isIdentityReset: false,
      },
      ctx.lease,
    ),
  ).rejects.toThrow('did not open its API socket');

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: expect.stringMatching(/^v_/u),
      kind: 'boot',
      how: 'lost',
      recovered: false,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('#bootVM configures the VM only after the disk that its caller is still making exists', async () => {
  const calls: string[] = [];
  const disk = { isReady: false, ready: Promise.withResolvers<void>() };
  const base = createTestVmOperations();
  const queued: string[] = [];

  // the test reads the boot operation to see which step it is on
  const operations: TestVmOperations = {
    ...base,
    createRunner: (definitions) => {
      const runner = base.createRunner(definitions);

      return {
        ...runner,
        start: async (definition, input) => {
          const outcome = await runner.start(definition, input);

          if (outcome.kind === 'queued') {
            queued.push(outcome.operationId);
          }

          return outcome;
        },
      };
    },
  };

  const ctx = setupTest({
    operations,
    runner: () => ({
      launch: (plan) => {
        const record = {
          impId: plan.paths.impId,
          vmId: plan.vmId,
          jailUid: null,
          vmm: { pid: 4242, startTicks: 0 },
          jailer: null,
          pageHandler: null,
          apiSocket: plan.paths.apiSocket,
        };

        mkdirSync(plan.paths.runDir, { recursive: true });
        writeGroupRecord(plan.paths, record);

        calls.push('launch');

        return Promise.resolve({ group: record, timings: {} });
      },
      configureBoot: () => {
        const call = disk.isReady ? 'configure after disk' : 'configure before disk';

        calls.push(call);

        return Promise.resolve();
      },
      resume: () => Promise.resolve(),
      waitForGuest: () =>
        Promise.resolve({ firecrackerVersion: 'v1', agentVersion: '0.1.0', timings: {} }),
    }),
  });

  const booting = ctx.runtime.bootVM(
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
      diskReady: disk.ready.promise,
    },
    ctx.lease,
  );

  // the boot is on its configure step while the disk is still being made
  await waitFor(async () => {
    const operation = await operations.readOperation(queued[0] ?? '');

    expect(operation?.currentStep).toBe('configureBoot');
  });

  await setImmediatePromise();

  const callsWhileDiskPends = [...calls];

  disk.isReady = true;

  disk.ready.resolve();

  await booting;

  expect({ callsWhileDiskPends, calls }).toStrictEqual({
    callsWhileDiskPends: ['launch'],
    calls: ['launch', 'configure after disk'],
  });
});

test('#bootVM fails a boot whose disk fails with the disk error, and stops the VM', async () => {
  const stopped: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      launch: (plan) => {
        const record = {
          impId: plan.paths.impId,
          vmId: plan.vmId,
          jailUid: null,
          vmm: null,
          jailer: null,
          pageHandler: null,
          apiSocket: plan.paths.apiSocket,
        };

        mkdirSync(plan.paths.runDir, { recursive: true });
        writeGroupRecord(plan.paths, record);

        return Promise.resolve({ group: record, timings: {} });
      },
      releaseVm: (paths) => {
        stopped.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  const booting = ctx.runtime.bootVM(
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
      diskReady: Promise.reject(new Error('the disk is full')),
    },
    ctx.lease,
  );

  await expect(booting).rejects.toThrow('the disk is full');

  expect(stopped).toStrictEqual(['vm']);
  expect(readGroupRecord(ctx.findPaths('vm'))).toBeNull();
});
