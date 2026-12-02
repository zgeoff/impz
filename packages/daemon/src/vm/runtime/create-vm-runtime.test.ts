import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { IMPD_USER } from '../../platform/process/impd-user';
import { buildMockHostIdentity } from '../../test-utils/vm/build-mock-host-identity';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import { createFirecrackerBackend } from '../backends/firecracker/create-firecracker-backend';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { readGroupRecord, writeGroupRecord } from '../backends/firecracker/group-record';
import type { VmOwner } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { buildImpsDir } from '../storage/build-imp-paths';
import type { ImpVmPaths } from '../storage/vm-paths';
import { createVmRuntime } from './create-vm-runtime';
import type { VmRuntimeDeps } from './create-vm-runtime';
import { NoJailCgroupError } from './no-jail-cgroup-error';

interface SetupOptions {
  readonly runner: (
    findPaths: (impId: string) => ImpVmPaths,
    ownedByImpd: VmOwner,
  ) => Partial<VmRunner>;
  readonly rows?: Awaited<ReturnType<VmRuntimeDeps['readImpRows']>>;
  readonly legacyPids?: ReadonlyMap<string, number>;
  readonly cgroups?: CpuCgroups;
}

function setupTest(options: Readonly<SetupOptions>) {
  const defaultRunner: VmRunner = {
    startVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    sleepVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    wakeVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    stopVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    releaseVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    removeJail: () => Promise.reject(new Error('the runner call is not stubbed')),
    removeOrphanJails: () => Promise.resolve([]),
    probeVmAlive: () => true,
    readVmStartTicks: () => 0,
    probeAgentReady: () => Promise.reject(new Error('the runner call is not stubbed')),
    readGuestUptimeMs: () => Promise.reject(new Error('the runner call is not stubbed')),
    growDrive: () => Promise.reject(new Error('the runner call is not stubbed')),
    readVmState: () => Promise.resolve('Running'),
    resumeVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    readPid: () => null,
    listVms: () => [],
    readVmOwner: () => ({ uid: IMPD_USER.uid, cgroup: null }),
    finishWake: () => Promise.reject(new Error('the runner call is not stubbed')),
    createTemplateVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    loadTemplateVm: () => Promise.reject(new Error('the runner call is not stubbed')),
    readGuestMemory: () => Promise.reject(new Error('the runner call is not stubbed')),
    requestPluggedMib: () => Promise.reject(new Error('the runner call is not stubbed')),
    adoptVm: () => null,
    watchUffdHandler: () => {},
  };

  const dataDir = mkdtempSync(join(tmpdir(), 'imp-vm-runtime-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  mkdirSync(buildImpsDir(dataDir), { recursive: true });

  const findPaths = (impId: string) => buildTestVmPaths(dataDir, impId);

  const runtime = createVmRuntime({
    runner: {
      ...defaultRunner,
      ...options.runner(findPaths, { uid: IMPD_USER.uid, cgroup: null }),
    },
    backend: createFirecrackerBackend(buildMockHostIdentity()),
    groups: createGroupIndex(dataDir),
    cgroups: options.cgroups ?? buildStubCpuCgroups().cgroups,
    firecrackerBin: 'firecracker',
    isJailed: true,
    dataDir,
    findPaths,
    findAddress: (slot) =>
      deriveSlotAddress(slot, {
        subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
        portBase: 20_000,
        prefix6: null,
      }),
    readImpRows: () => Promise.resolve(options.rows ?? new Map()),
    readLegacyPids: () => Promise.resolve(options.legacyPids ?? new Map()),
  });

  // the group record that a VM impd started leaves in the run directory of its imp
  const writeGroup = (
    impId: string,
    vmId: string,
    vmmPid: number | null,
    jailUid: number | null,
  ) => {
    const paths = findPaths(impId);

    mkdirSync(paths.runDir, { recursive: true });

    writeGroupRecord(paths, {
      impId,
      vmId,
      jailUid,
      vmm: vmmPid === null ? null : { pid: vmmPid, startTicks: 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });

    return buildFirecrackerHandle(vmId);
  };

  return { runtime, writeGroup, findPaths, ownedByImpd: { uid: IMPD_USER.uid, cgroup: null } };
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

test('#stopVm throws VmSurvivedError and keeps the jail when a process survives', () => {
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

  expect(outcome).rejects.toThrowWithMessage(VmSurvivedError, 'firecracker 10 survived SIGKILL');
  expect(removals).toStrictEqual([]);
});

test('#stopVm stops the VM of the record when a stray survives, and keeps the jail', () => {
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

  expect(outcome).rejects.toThrowWithMessage(VmSurvivedError, 'firecracker 20 survived SIGKILL');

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

  expect(ctx.runtime.probeVm(buildFirecrackerHandle('v_unknown'))).resolves.toBeFalse();
});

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
    legacyPids: new Map([
      ['named', 10],
      ['other', 99],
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
    rows: new Map([['dev', { name: 'dev', jailUid: 900_001 }]]),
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

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [
        { pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
        { pid: 20, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd },
      ],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      stopVm: (pid) => (pid === 20 ? Promise.reject(new Error('stop failed')) : Promise.resolve()),
      resumeVm: (pid) => {
        resumed.push(pid);

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const vms = await ctx.runtime.adoptVms();

  expect({
    phases: vms.map((vm) => vm.phase),
    hasStrays: vms.map((vm) => vm.hasStrays),
    hasLiveStrays: vms.map((vm) => vm.hasLiveStrays),
    resumed,
  }).toStrictEqual({
    phases: ['paused'],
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
    rows: new Map([['kept', { name: 'kept', jailUid: null }]]),
  });

  mkdirSync(ctx.findPaths('kept').runDir, { recursive: true });
  mkdirSync(ctx.findPaths('leftover').runDir, { recursive: true });

  await ctx.runtime.adoptVms();

  expect(swept).toStrictEqual([['kept']]);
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

test('#wakeVm takes the cgroup that #setupCgroup made, and makes none of its own', async () => {
  const stub = buildStubCpuCgroups();
  const procsPaths: (string | undefined)[] = [];

  const ctx = setupTest({
    runner: () => ({
      wakeVm: (plan) => {
        procsPaths.push(plan.cgroup?.procsPath);

        return Promise.reject(new Error('stop here'));
      },
    }),
    cgroups: stub.cgroups,
  });

  const placement = {
    impId: 'dev',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
  };

  ctx.runtime.setupCgroup(placement);

  const [woken] = await Promise.allSettled([
    ctx.runtime.wakeVm({ ...placement, readOnlyFiles: [] }),
  ]);

  expect({ woken: woken.status, setups: stub.calls, procsPaths }).toStrictEqual({
    woken: 'rejected',
    setups: ['setup dev null/100'],
    procsPaths: ['/sys/fs/cgroup/imps/dev/cgroup.procs'],
  });
});

test('#traits describe the firecracker backend', () => {
  const ctx = setupTest({ runner: () => ({}) });

  expect(ctx.runtime.traits).toStrictEqual({
    vmm: 'firecracker',
    hasDiffMemory: true,
    hasHugePages: true,
    hasJail: true,
    isRestoreStrict: false,
  });
});

test('#adoptVms wakes a paused VM only after admission has admitted it', async () => {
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

  await vm.wake(() => {
    calls.push('admit');

    return Promise.resolve();
  });

  expect(calls).toStrictEqual(['admit', 'resume', 'agent wait']);
});

test('#adoptVms leaves a paused VM paused when admission refuses its RAM', async () => {
  const resumed: string[] = [];

  const ctx = setupTest({
    runner: (findPaths, ownedByImpd) => ({
      listVms: () => [{ pid: 10, apiSocket: findPaths('dev').apiSocket, owner: ownedByImpd }],
      adoptVm: () => buildFirecrackerHandle('v_one'),
      readVmState: () => Promise.resolve('Paused'),
      resumeVm: () => {
        resumed.push('resume');

        return Promise.resolve();
      },
    }),
  });

  ctx.writeGroup('dev', 'v_one', 10, null);

  const [vm] = await ctx.runtime.adoptVms();

  invariant(vm !== undefined);

  const woken = vm.wake(() => Promise.reject(new Error('no room')));

  expect(woken).rejects.toThrowWithMessage(Error, 'no room');

  await woken.catch(() => {});

  expect(resumed).toStrictEqual([]);
});

test('#dialAgent rejects a connection to a VM that no record names', () => {
  const ctx = setupTest({ runner: () => ({}) });

  expect(
    ctx.runtime.dialAgent(buildFirecrackerHandle('v_unknown')).connect(1024),
  ).rejects.toThrowWithMessage(Error, 'no VM v_unknown is known');
});
