import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { NoJailCgroupError } from '../../core/drivers/vm/no-jail-cgroup-error';
import { buildFirecrackerHandle, buildVmId } from '../../core/drivers/vm/vm-handle';
import { VmSurvivedError } from '../../core/drivers/vm/vm-survived-error';
import { readImpByName } from '../../platform/db/list-imps';
import { IMPD_USER } from '../../platform/process/impd-user';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createTestVmRuntime } from '../../test-utils/vm/create-test-vm-runtime';
import { startStubFirecracker } from '../../test-utils/vm/start-stub-firecracker';
import {
  readGroupRecord,
  removeGroupRecord,
  writeGroupRecord,
} from '../backends/firecracker/group-record';
import { probeProcessAlive } from '../backends/firecracker/start-firecracker';

function setupTest(options: Parameters<typeof createTestVmRuntime>[0] = {}) {
  return createTestVmRuntime(options);
}

test('#stopVm stops every process on the socket of the group, then removes the jail', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid, _paths, isGraceful) => {
        calls.push(`stop ${String(pid)} ${String(isGraceful)}`);

        return Promise.resolve();
      },
      removeJail: () => {
        calls.push('remove jail');

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['stop 20 false', 'stop 10 false', 'remove jail']);
});

test('#stopVm throws VmSurvivedError and keeps the jail when a process survives', async () => {
  const removals: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      stopVm: (pid) => Promise.reject(new VmSurvivedError(pid)),
      removeJail: (paths) => {
        removals.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);
  const outcome = ctx.runtime.stopVm(handle, { isGraceful: true });

  await expect(outcome).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 10 survived SIGKILL',
  );

  expect(removals).toStrictEqual([]);
});

test('#stopVm stops the VM of the record when a stray survives, and keeps the jail', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid) => {
        calls.push(`stop ${String(pid)}`);

        return pid === 20 ? Promise.reject(new VmSurvivedError(pid)) : Promise.resolve();
      },
      removeJail: () => {
        calls.push('remove jail');

        return Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);
  const outcome = ctx.runtime.stopVm(handle, { isGraceful: false });

  await expect(outcome).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 20 survived SIGKILL',
  );

  expect({
    calls,
    vmId: readGroupRecord(ctx.findPaths('dev'))?.vmId,
  }).toStrictEqual({ calls: ['stop 20', 'stop 10'], vmId: 'v_one' });
});

test('#stopVm leaves a live process alone when another jail owns it', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      readVmOwner: () => ({ uid: 900_002, cgroup: '/imps/other' }),
      stopVm: (pid) => {
        calls.push(`stop ${String(pid)}`);

        return Promise.resolve();
      },
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, 900_001);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['release']);
});

test('#stopVm does nothing for a VM that no record names', async () => {
  const ctx = setupTest({ runner: () => ({}) });

  await ctx.runtime.stopVm(buildFirecrackerHandle('v_unknown'), { isGraceful: false });

  await expect(ctx.runtime.probeVm(buildFirecrackerHandle('v_unknown'))).resolves.toBeFalse();
});

test.each([
  { startTicks: 31, matches: true },
  { startTicks: 32, matches: false },
])(
  'it links adoption to the earlier process only with matching start ticks ($startTicks)',
  async (row) => {
    const ctx = setupTest({
      runner: (findPaths, owner) => ({
        listVms: () => [{ pid: 70, apiSocket: findPaths('elm').apiSocket, owner }],
        readVmStartTicks: () => 31,
        adoptVm: (paths, pid) => {
          writeGroupRecord(paths, {
            impId: 'elm',
            vmId: 'v_adopted',
            apiSocket: paths.apiSocket,
            vmm: { pid, startTicks: row.startTicks },
            jailUid: null,
            jailer: null,
            pageHandler: null,
          });

          return buildFirecrackerHandle('v_adopted');
        },
      }),
    });

    const paths = ctx.createImpDir('elm');

    const [before] = await ctx.runtime.listMemoryVMs();

    invariant(before);

    expect(readGroupRecord(paths)).toBeNull();
    expect(before.impID).toBeNull();

    const [adopted] = await ctx.runtime.adoptVms();

    expect(adopted?.handle.vmId).toBe('v_adopted');

    const previous = row.matches ? before.vmID : undefined;

    expect(adopted?.previousVMID).toBe(previous);
  },
);

test('#adoptVms returns the group of a VM whose imp row never committed', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('lost').apiSocket, owner: ownedByImpd }],
      adoptVm: (paths, pid) => {
        adopted.push(`${paths.impId} ${String(pid)}`);

        return buildFirecrackerHandle('v_lost');
      },
    }),
  });

  ctx.writeGroup('lost', 'v_lost', 10, null);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, adopted }).toStrictEqual({
    vms: [
      {
        handle: buildFirecrackerHandle('v_lost'),
        impId: 'lost',
        phase: 'running',
        hasStrays: false,
        hasLiveStrays: false,
        isNamedByLegacyRow: false,
        resume: expect.toBeFunction(),
        adoptCgroup: expect.toBeFunction(),
        wake: expect.toBeFunction(),
      },
    ],
    adopted: ['lost 10'],
  });
});

test('#adoptVms marks a VM as named by the legacy row only when the kept pid is its own', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('named').apiSocket, owner: ownedByImpd },
        { pid: 11, apiSocket: findPaths('other').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: (paths) => buildFirecrackerHandle(`v_${paths.impId}`),
    }),
    imps: new Map([
      ['named', { name: 'named', jailUid: null, legacyPid: 10 }],
      ['other', { name: 'other', jailUid: null, legacyPid: 99 }],
    ]),
  });

  ctx.writeGroup('named', 'v_named', 10, null);
  ctx.writeGroup('other', 'v_other', 11, null);

  const vms = await ctx.runtime.adoptVms();

  expect(
    vms
      .map((vm) => [vm.impId, vm.isNamedByLegacyRow] as const)
      .toSorted((left, right) => left[0].localeCompare(right[0])),
  ).toStrictEqual([
    ['named', true],
    ['other', false],
  ]);
});

test('#adoptVms refuses a group whose process the jail uid shows to be another imp', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      listVms: () => [
        {
          pid: 10,
          apiSocket: findPaths('dev').apiSocket,
          owner: { uid: 900_002, cgroup: '/imps/other' },
        },
      ],
      adoptVm: (paths) => {
        adopted.push(paths.impId);

        return null;
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, 900_001);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, adopted }).toStrictEqual({ vms: [], adopted: [] });
});

test('#adoptVms proves a VM that an older impd started by the jail uid of its row', async () => {
  const jailUids: (number | null)[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      listVms: () => [
        {
          pid: 10,
          apiSocket: findPaths('dev').apiSocket,
          owner: { uid: 900_001, cgroup: '/init' },
        },
      ],
      adoptVm: (_paths, _pid, jailUid) => {
        jailUids.push(jailUid);

        return buildFirecrackerHandle('v_new');
      },
    }),
    imps: new Map([['dev', { name: 'dev', jailUid: 900_001, legacyPid: null }]]),
  });

  mkdirSync(ctx.findPaths('dev').runDir, { recursive: true });

  const vms = await ctx.runtime.adoptVms();

  expect(vms.map((vm) => vm.handle)).toStrictEqual([buildFirecrackerHandle('v_new')]);
  expect(jailUids).toStrictEqual([900_001]);
});

test('#adoptVms leaves a paused VM paused until its resume is called', async () => {
  const resumed: number[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: (pid) => {
        resumed.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const adoptedResumes = [...resumed];

  const after = await vm.resume();

  expect({ phase: vm.phase, adoptedResumes, after, resumed }).toStrictEqual({
    phase: 'paused',
    adoptedResumes: [],
    after: 'running',
    resumed: [10],
  });
});

test('#adoptVms reports a paused phase when the resume of its VM fails', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => Promise.reject(new Error('resume failed')),
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const phase = await vm.resume();

  expect(phase).toBe('paused');
});

test('#adoptVms returns a VM whose imp has no row and no directory, found in the process scan', async () => {
  const adopted: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 30, apiSocket: findPaths('ghost').apiSocket, owner: ownedByImpd }],
      adoptVm: (paths) => {
        adopted.push(paths.impId);

        return buildFirecrackerHandle('v_ghost');
      },
    }),
  });

  const vms = await ctx.runtime.adoptVms();

  expect({ impIds: vms.map((vm) => vm.impId), adopted }).toStrictEqual({
    impIds: ['ghost'],
    adopted: ['ghost'],
  });
});

test('#stopVm stops a stray without its page handler, and the VM of the record with it', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid, _paths, _isGraceful, isStray = false) => {
        calls.push(`stop ${String(pid)} stray=${String(isStray)}`);

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(calls).toStrictEqual(['stop 20 stray=true', 'stop 10 stray=false']);
});

test('#removeJail removes the jail of an imp that has no group', async () => {
  const removals: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeJail: (paths) => {
        removals.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  await ctx.runtime.removeJail('dev');

  expect(removals).toStrictEqual(['dev']);
});

test('#adoptVms stops the VMs of the socket that the record does not name', async () => {
  const stopped: number[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      stopVm: (pid) => {
        stopped.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const vms = await ctx.runtime.adoptVms();

  expect({
    adopted: vms.map((vm) => ({
      hasStrays: vm.hasStrays,
      hasLiveStrays: vm.hasLiveStrays,
    })),
    stopped,
  }).toStrictEqual({
    adopted: [{ hasStrays: true, hasLiveStrays: false }],
    stopped: [20],
  });
});

test('#adoptVms does not resume a paused VM that shares its socket with another', async () => {
  const resumed: number[] = [];
  const queries: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => {
        queries.push('read');

        return Promise.resolve('Paused');
      },
      stopVm: (pid) => (pid === 20 ? Promise.reject(new Error('stop failed')) : Promise.resolve()),
      resumeVm: (pid) => {
        resumed.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const record = readGroupRecord(ctx.findPaths('dev'));

  invariant(record);

  ctx.groups.write(ctx.findPaths('dev'), { ...record, stage: 'paused' });

  const vms = await ctx.runtime.adoptVms();

  expect({
    queries,
    phases: vms.map((vm) => vm.phase),
    hasStrays: vms.map((vm) => vm.hasStrays),
    hasLiveStrays: vms.map((vm) => vm.hasLiveStrays),
    resumed,
  }).toStrictEqual({
    phases: ['paused'],
    queries: [],
    hasStrays: [true],
    hasLiveStrays: [true],
    resumed: [],
  });
});

test('#adoptVms removes the jail of an imp that has no row, though its directory remains', async () => {
  const swept: (readonly string[])[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeOrphanJails: (impIds) => {
        swept.push([...impIds]);

        return Promise.resolve([]);
      },
    }),
    imps: new Map([['kept', { name: 'kept', jailUid: null, legacyPid: null }]]),
  });

  mkdirSync(ctx.findPaths('kept').runDir, { recursive: true });
  mkdirSync(ctx.findPaths('leftover').runDir, { recursive: true });

  await ctx.runtime.adoptVms();

  expect(swept).toStrictEqual([['kept']]);
});

test('#adoptVms removes the jail and the record of a group that no process serves', async () => {
  const removed: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      removeJail: (paths) => {
        removed.push(paths.impId);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('gone', 'v_gone', null, null);

  const vms = await ctx.runtime.adoptVms();

  expect({ vms, removed, record: readGroupRecord(ctx.findPaths('gone')) }).toStrictEqual({
    vms: [],
    removed: ['gone'],
    record: null,
  });
});

test('#adoptVms keeps the record of a group that no process serves while its jail stays', async () => {
  const ctx = setupTest({
    runner: () => ({ removeJail: () => Promise.reject(new Error('jail busy')) }),
  });

  ctx.writeGroup('gone', 'v_gone', null, null);

  await ctx.runtime.adoptVms();

  expect(readGroupRecord(ctx.findPaths('gone'))).not.toBeNull();
});

test('#stopVm keeps the group until the jail is gone, so a retry removes the jail again', async () => {
  let removals = 0;

  const ctx = setupTest({
    runner: () => ({
      releaseVm: () => Promise.resolve(),
      removeJail: () => {
        removals += 1;

        return removals === 1 ? Promise.reject(new Error('jail busy')) : Promise.resolve();
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', null, null);

  const [first] = await Promise.allSettled([ctx.runtime.stopVm(handle, { isGraceful: false })]);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect({ first: first.status, removals }).toStrictEqual({ first: 'rejected', removals: 2 });
});

test('#stopVm removes the group record once the jail is gone', async () => {
  const ctx = setupTest({
    runner: () => ({ releaseVm: () => Promise.resolve(), removeJail: () => Promise.resolve() }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', null, null);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect(readGroupRecord(ctx.findPaths('dev'))).toBeNull();
});

test('#stopVm and #probeVm treat a process that took the pid of the VM as no VM', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: () => ({
      readVmStartTicks: () => 777,
      stopVm: () => {
        calls.push('stop');

        return Promise.resolve();
      },
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  const isAlive = await ctx.runtime.probeVm(handle);

  await ctx.runtime.stopVm(handle, { isGraceful: false });

  expect({ isAlive, calls }).toStrictEqual({ isAlive: false, calls: ['release'] });
});

test('#probeVmGone keeps the VM charge when its record is missing but its socket has a process', async () => {
  let pid = 0;

  const ctx = setupTest({
    runner: (findPaths, owner) => ({
      listVms: () => [{ pid, owner, apiSocket: findPaths('vm').apiSocket }],
    }),
  });

  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  pid = vm.pid;

  const handle = buildFirecrackerHandle('v_missing');

  const phase = await ctx.runtime.readVmPhase(handle);

  const isGone = ctx.runtime.probeVmGone('vm', handle.vmId);

  expect({ phase, isGone, isAlive: probeProcessAlive(vm.pid, paths.apiSocket) }).toStrictEqual({
    phase: 'gone',
    isGone: false,
    isAlive: true,
  });
});

test.each([
  {
    name: 'runs in the cgroup of the other imp',
    owner: { uid: 900_002, cgroup: '/imps/other' },
    isGone: true,
  },
  {
    name: 'runs as impd outside the cgroup of any imp',
    owner: { uid: IMPD_USER.uid, cgroup: '/' },
    isGone: true,
  },
  {
    name: 'runs in the cgroup of this imp',
    owner: { uid: 900_000, cgroup: '/imps/vm' },
    isGone: false,
  },
  {
    name: 'has a jailed owner and no cgroup to name its imp',
    owner: { uid: 900_000, cgroup: '/' },
    isGone: false,
  },
  { name: 'has an owner that cannot be read', owner: { uid: null, cgroup: null }, isGone: false },
])(
  '#probeVmGone and #probeDiskFree answer $isGone while a stray on the socket of another imp $name',
  (row) => {
    const ctx = setupTest({
      runner: (findPaths) => ({
        listVms: () => [{ pid: 4242, owner: row.owner, apiSocket: findPaths('other').apiSocket }],
        readVmStartTicks: () => 7,
      }),
    });

    ctx.createImpDir('vm');

    expect({
      isVmGone: ctx.runtime.probeVmGone('vm', 'v_exited'),
      isDiskFree: ctx.runtime.probeDiskFree('vm'),
    }).toStrictEqual({ isVmGone: row.isGone, isDiskFree: row.isGone });
  },
);

test('#setupCgroup throws NoJailCgroupError when a jailed imp can have no cgroup', () => {
  const ctx = setupTest({
    runner: () => ({}),
    cgroups: buildStubCpuCgroups({ isEnforced: false }).cgroups,
  });

  expect(() => {
    ctx.runtime.setupCgroup({
      impId: 'dev',
      slot: 1,
      cpu: { limit: null, weight: 100 },
      memoryMib: 512,
      jailUid: 900_001,
    });
  }).toThrow(NoJailCgroupError);
});

test('#traits describe the firecracker backend', () => {
  const ctx = setupTest({ runner: () => ({}) });

  expect(ctx.runtime.traits).toStrictEqual({
    vmm: 'firecracker',
    hasDiffMemory: true,
    hasHugePages: true,
    hasJail: true,
    hasMemoryCapture: false,
    isRestoreStrict: false,
  });
});

test('#adoptVms resumes a paused VM before it waits for its agent', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => {
        calls.push('resume');

        return Promise.resolve();
      },
      finishWake: () => {
        calls.push('agent wait');

        return Promise.resolve({ agentVersion: '1.0.0', firecrackerVersion: 'v1.17.0' });
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  await vm.wake();

  expect(calls).toStrictEqual(['resume', 'agent wait']);
});

test('#dialAgent rejects a connection to a VM that no record names', async () => {
  const ctx = setupTest({ runner: () => ({}) });

  await expect(
    ctx.runtime.dialAgent(buildFirecrackerHandle('v_unknown')).connect(1024),
  ).rejects.toThrowWithMessage(Error, 'no VM v_unknown is known');
});

test('it runs boot, wake and sleep as steps in a fixed order', async () => {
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

test('#stopVm throws the survivor of the record when a stray fails to stop in another way', async () => {
  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      stopVm: (pid) => {
        const failure = pid === 20 ? new Error('stray stop failed') : new VmSurvivedError(pid);

        return Promise.reject(failure);
      },
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await expect(ctx.runtime.stopVm(handle, { isGraceful: false })).rejects.toThrowWithMessage(
    VmSurvivedError,
    'firecracker 10 survived SIGKILL',
  );
});

test.each([
  { prepare: 'stop', cut: 'launch' },
  { prepare: 'sleep', cut: 'launch' },
  { prepare: 'sleep', cut: 'loadMemory' },
  { prepare: 'sleep', cut: 'resume' },
] as const)('it holds a VM lost after $cut when restarting from $prepare', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest().startGuest(stack);

  await ctx.client.imps[row.prepare]({ name: 'dev' });

  const held = ctx.fake.holdCall(row.cut, 'after');

  ignoreRejection(ctx.client.imps.start({ name: 'dev' }), 'impd restarts during launch');

  await held.reached;

  writeFileSync(ctx.taintPath, '128');

  ctx.fake.alive.clear();

  await ctx.restartImpd();

  const imp = await readImpByName(ctx.db, 'dev');

  expect([imp?.hasOopsHold, imp?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
});

test.each([
  { prepare: 'sleep', cut: 'loadMemory', failure: 'load' },
  { prepare: 'sleep', cut: 'resume', failure: 'guestResume' },
  { prepare: 'stop', cut: 'resume', failure: 'guestResume' },
] as const)('it holds a lost VM before retrying $cut after $prepare', async (row) => {
  await using stack = new AsyncDisposableStack();

  const ctx = await setupTest().startGuest(stack);

  await ctx.client.imps[row.prepare]({ name: 'dev' });

  const held = ctx.fake.holdCall(row.cut, 'before');
  const starting = ctx.client.imps.start({ name: 'dev' });

  await held.reached;

  writeFileSync(ctx.taintPath, '128');

  ctx.fake.alive.clear();
  ctx.fake.queue(row.failure, 'fail');
  held.release();

  await expect(starting).rejects.toThrow();

  const imp = await readImpByName(ctx.db, 'dev');

  expect([imp?.hasOopsHold, imp?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
});

test.each(['stop', 'sleep'] as const)(
  'it holds an interrupted launch from %s when the group is already gone',
  async (prepare) => {
    await using stack = new AsyncDisposableStack();

    const ctx = await setupTest().startGuest(stack);

    await ctx.client.imps[prepare]({ name: 'dev' });

    const before = await readImpByName(ctx.db, 'dev');

    invariant(before);

    const paths = buildTestVmPaths(ctx.dataDir, before.id);
    const held = ctx.fake.holdCall('launch', 'after');

    ignoreRejection(ctx.client.imps.start({ name: 'dev' }), 'impd restarts during launch');

    await held.reached;

    invariant(readGroupRecord(paths));
    writeFileSync(ctx.taintPath, '128');

    ctx.fake.alive.clear();

    removeGroupRecord(paths);

    await ctx.restartImpd();

    const after = await readImpByName(ctx.db, 'dev');

    expect([after?.hasOopsHold, after?.vmId, ctx.fake.alive.size]).toStrictEqual([true, null, 0]);
  },
);

test('#records tells that impd stopped the VM of a record that outlived the stop', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_one',
    jailUid: null,
    vmm: { pid: 10, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stopped: true,
  });

  expect(ctx.runtime.records.read('v_one')).toStrictEqual({
    impID: 'vm',
    pid: expect.anything(),
    launchedAtMs: null,
    hasLaunched: false,
    isStopped: true,
  });
});

test.each(['reused PID', 'two live processes'])(
  'it refuses guest operations when another process can serve the socket (%s)',
  async (situation) => {
    const ctx = setupTest({
      runner: (paths, owner) =>
        situation === 'reused PID'
          ? { readVmStartTicks: () => 777 }
          : {
              listVms: () => [
                { pid: 10, owner, apiSocket: paths('dev').apiSocket },
                { pid: 11, owner, apiSocket: paths('dev').apiSocket },
              ],
            },
    });

    const handle = ctx.writeGroup('dev', 'v_old', 10, null);
    const hotplug = ctx.runtime.hotplug;

    invariant(hotplug);

    const ready = await ctx.runtime.probeAgent(handle);
    const uptime = await ctx.runtime.readGuestUptimeMs(handle);

    const calls = await Promise.allSettled([
      ctx.runtime.dialAgent(handle).connect(1024),
      ctx.runtime.growDisk(handle, 4096),
      hotplug.readGuestMemory(handle),
      hotplug.requestPluggedMib(handle, 64),
    ]);

    expect([
      ready,
      uptime,
      calls.map(
        (result) =>
          result.status === 'rejected' && result.reason instanceof Error && result.reason.message,
      ),
    ]).toStrictEqual([
      false,
      null,
      Array.from({ length: 4 }, () => 'VM v_old is no longer running'),
    ]);
  },
);

test('it stops verified processes without sending a graceful shutdown through a shared socket', async () => {
  const stops: { pid: number; graceful: boolean }[] = [];

  const ctx = setupTest({
    runner: (findPaths, owner) => ({
      listVms: () => [
        { pid: 10, owner, apiSocket: findPaths('dev').apiSocket },
        { pid: 11, owner, apiSocket: findPaths('dev').apiSocket },
        {
          pid: 12,
          owner: { uid: 900_005, cgroup: '/imps/foreign' },
          apiSocket: findPaths('dev').apiSocket,
        },
      ],
      stopVm: (pid, _paths, graceful) => {
        stops.push({ pid, graceful });

        return Promise.resolve();
      },
      removeJail: () => Promise.resolve(),
    }),
  });

  const handle = ctx.writeGroup('dev', 'v_one', 10, null);

  await ctx.runtime.stopVm(handle, { isGraceful: true });

  expect(stops).toStrictEqual([
    { pid: 11, graceful: false },
    { pid: 10, graceful: false },
  ]);
});

test.each(['before adoption', 'after adoption'])(
  'it sends no request over a socket that another jail names %s',
  async (when) => {
    const calls: string[] = [];
    let shared = when === 'before adoption';

    const ctx = setupTest({
      runner: (findPaths, owner) => ({
        listVms: () => [
          { pid: 10, owner, apiSocket: findPaths('dev').apiSocket },
          ...(shared
            ? [
                {
                  pid: 11,
                  owner: { uid: 900_005, cgroup: '/imps/foreign' },
                  apiSocket: findPaths('dev').apiSocket,
                },
              ]
            : []),
        ],
        adoptVm: () => buildFirecrackerHandle('v_one'),
        readVmState: () => {
          calls.push('read');

          return Promise.resolve('Paused');
        },
        resumeVm: () => {
          calls.push('resume');

          return Promise.resolve();
        },
        finishWake: () => {
          calls.push('agent');

          return Promise.resolve({ agentVersion: '1', firecrackerVersion: '1' });
        },
      }),
    });

    ctx.writeGroup('dev', 'v_one', 10, null);

    const [vm] = await ctx.runtime.adoptVms();

    invariant(vm);

    shared = true;

    const result = await vm.resume();

    await expect(vm.wake()).rejects.toThrow();

    const expected = when === 'before adoption' ? [] : ['read'];

    expect([result, calls]).toStrictEqual(['unresponsive', expected]);
  },
);
