import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { IMPD_USER } from '../../platform/process/impd-user';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { writeGroupRecord } from '../backends/firecracker/group-record';
import type { VmOwner } from '../backends/firecracker/start-firecracker';
import type { VmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { VmSurvivedError } from '../imps-contract/vm-survived-error';
import { buildImpPaths, buildImpsDir } from '../storage/build-imp-paths';
import type { ImpPaths } from '../storage/build-imp-paths';
import { createVmRuntime } from './create-vm-runtime';
import type { ImpRow } from './create-vm-runtime';

interface SetupOptions {
  readonly runner: (
    findPaths: (impId: string) => ImpPaths,
    ownedByImpd: VmOwner,
  ) => Partial<VmRunner>;
  readonly rows?: ReadonlyMap<string, ImpRow>;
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

  const findPaths = (impId: string) => buildImpPaths(dataDir, impId);

  const runtime = createVmRuntime({
    runner: {
      ...defaultRunner,
      ...options.runner(findPaths, { uid: IMPD_USER.uid, cgroup: null }),
    },
    groups: createGroupIndex(dataDir),
    cgroups: buildStubCpuCgroups().cgroups,
    firecrackerBin: 'firecracker',
    isJailed: true,
    findPaths,
    findAddress: (slot) =>
      deriveSlotAddress(slot, {
        subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
        portBase: 20_000,
        prefix6: null,
      }),
    listImpIds: () => readdirSync(buildImpsDir(dataDir)),
    readImpRows: () => Promise.resolve(options.rows ?? new Map()),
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
        pid: 10,
        finishWake: expect.toBeFunction(),
      },
    ],
    adopted: ['lost 10'],
  });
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

test('#adoptVms resumes a VM that a cut sleep left paused', async () => {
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

  const vms = await ctx.runtime.adoptVms();

  expect({ phases: vms.map((vm) => vm.phase), resumed }).toStrictEqual({
    phases: ['running'],
    resumed: [10],
  });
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

  expect({ adopted: vms.map((vm) => vm.pid), stopped }).toStrictEqual({
    adopted: [10],
    stopped: [20],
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
