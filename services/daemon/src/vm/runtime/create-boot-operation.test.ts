import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createVmSteps } from '../../drivers/vm/create-vm-steps';
import { deriveSlotAddress } from '../../host-net/net/derive-slot-address';
import { buildMockSlotLease } from '../../test-utils/host-net/build-mock-slot-lease';
import { buildMockGuestLink } from '../../test-utils/vm/build-mock-guest-link';
import { buildStubJails } from '../../test-utils/vm/build-stub-jails';
import { buildStubWakeDependencies } from '../../test-utils/vm/build-stub-wake-dependencies';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startStubFirecrackerApi } from '../../test-utils/vm/start-stub-firecracker-api';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { createFirecrackerClient } from '../backends/firecracker/firecracker-client';
import { readGroupRecord } from '../backends/firecracker/group-record';
import type { BootConfig } from '../backends/firecracker/types';
import { createVmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { buildBootParams } from './build-boot-params';
import { createBootOperation } from './create-boot-operation';
import type { BootOperationDeps } from './create-boot-operation';
import { createGroupFinder } from './create-group-finder';
import { createLaunchSteps } from './create-launch-steps';
import type { VmSteps } from './vm-steps';

function setupTest() {
  const configs: BootConfig[] = [];
  const paths = buildTestVmPaths('/data', 'imp-1');

  const steps: VmSteps = {
    launch: () => Promise.reject(new Error('the step call is not stubbed')),
    inspect: () => Promise.reject(new Error('the step call is not stubbed')),
    configureBoot: (_handle, config) => {
      configs.push(config);

      return Promise.resolve();
    },
    loadMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    resume: () => Promise.reject(new Error('the step call is not stubbed')),
    waitForGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    waitForParkedGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    claimParkedGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    claimGuest: () => Promise.reject(new Error('the step call is not stubbed')),
    checkMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    copyMemoryBase: () => Promise.reject(new Error('the step call is not stubbed')),
    pause: () => Promise.reject(new Error('the step call is not stubbed')),
    writeMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    readDirtyTracking: () => Promise.reject(new Error('the step call is not stubbed')),
    finishMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    commitMemory: () => Promise.reject(new Error('the step call is not stubbed')),
    stop: () => Promise.reject(new Error('the step call is not stubbed')),
  };

  // the lease that the slot holds now, which the guest's link and tap come from
  const lease = buildMockSlotLease({
    impId: 'imp-1',
    slot: 1,
    leaseId: 'lease-2',
    link: buildMockGuestLink({ ip: '10.66.0.2/30' }),
    attachment: { kind: 'host-tap', tap: 'imp1' },
  });

  const createOperation = (changes: Partial<BootOperationDeps>) =>
    createBootOperation({
      steps,
      groups: createGroupIndex(null),
      firecrackerBin: 'firecracker',
      findVmPaths: () => paths,
      findGroup: () => null,
      findAddress: (slot) =>
        deriveSlotAddress(slot, {
          subnet: { network: 0x0a_42_00_00, prefixLength: 16 },
          portBase: 20_000,
          prefix6: null,
        }),
      readLease: () => Promise.resolve(lease),
      describeFailure: () => ({ reason: 'stubbed', logTail: '' }),
      admitRecovered: () => Promise.resolve(),
      setupCgroup: () => null,
      findJail: () => null,
      awaitDisk: () => Promise.resolve(),
      ...changes,
    });

  const runConfigure = (params: ReturnType<typeof buildBootParams>) => {
    const step = createOperation({}).definition.steps.find(
      (candidate) => candidate.name === 'configureBoot',
    );

    invariant(step, 'step configureBoot is missing');

    return step.run({
      operationId: 'op-1',
      targetId: 'imp-1',
      params,
      signal: new AbortController().signal,
      undoRecord: null,
      writeUndo: () => Promise.resolve(),
    });
  };

  return { configs, lease, runConfigure, createOperation };
}

test.each([
  { isWedged: false, argvHidden: false, phase: 'launched' },
  { isWedged: true, argvHidden: false, phase: 'unresponsive' },
  { isWedged: false, argvHidden: true, phase: 'unresponsive' },
])('it undoes a cut cold boot in phase $phase with hidden argv $argvHidden', async (row) => {
  const ctx = setupTest();
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-boot-replay-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(dataDir, 'imp-1');
  const procRoot = join(dataDir, 'proc');
  const procEntry = join(procRoot, '42');

  mkdirSync(paths.runDir, { recursive: true });
  mkdirSync(procEntry, { recursive: true });
  writeFileSync(paths.disk, 'keep');
  writeFileSync(join(procEntry, 'stat'), `42 (firecracker) S 1 ${'0 '.repeat(17)}5150 0`);

  const cmdline = join(procEntry, 'cmdline');
  const argv = `firecracker\0--api-sock\0${paths.apiSocket}\0`;
  const initialArgv = row.argvHidden ? '' : argv;

  writeFileSync(cmdline, initialArgv);
  writeFileSync(join(procEntry, 'cgroup'), '0::/imps/imp-1\n');

  const groups = createGroupIndex(dataDir);

  groups.write(paths, {
    impId: 'imp-1',
    vmId: 'v_boot',
    jailUid: null,
    vmm: { pid: 42, startTicks: 5150 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  startStubFirecrackerApi(paths.apiSocket, {
    isWedged: row.isWedged,
    answers: { 'GET /': { status: 200, body: { state: 'Not started' } } },
  });

  const stub = buildStubJails();
  const stopped: number[] = [];

  const runner = {
    ...createVmRunner(stub.jails, {
      groups,
      procRoot,
      readFile: readFileSync,
      fetch,
      createClient: (socket) =>
        createFirecrackerClient(fetch, socket, { requestMs: 50, snapshotMs: 50 }),
      run: runCommand,
      spawn: () => {
        throw new Error('the interrupted cold boot must be undone');
      },
    }),
    stopVm: (pid: number) => {
      stopped.push(pid);

      rmSync(procEntry, { recursive: true });

      return Promise.resolve();
    },
  };

  let nowMs = 0;

  const driver = createVmSteps({
    dataDir,
    runner,
    groups,
    clock: {
      now: () => nowMs,
      sleep: (delayMs) => {
        nowMs += delayMs;

        writeFileSync(cmdline, argv);

        return Promise.resolve();
      },
    },
    stateWaitMs: 0,
    findVmPaths: () => paths,
    prepareLaunchPaths: () => paths,
  });

  const finder = createGroupFinder({ runner, groups, findVmPaths: () => paths });

  const launch = createLaunchSteps({
    kind: 'boot',
    clock: systemClock,
    groups,
    steps: driver,
    findGroup: finder.findGroup,
    probeVmGone: () => false,
    wake: buildStubWakeDependencies(),
  });

  const boot = ctx.createOperation({ groups, findGroup: finder.findGroup, steps: launch.steps });
  const step = boot.definition.steps.find((candidate) => candidate.name === 'launch');

  invariant(step?.resolve && step.undo);

  const handle = buildFirecrackerHandle('v_boot');

  const phase = await driver.inspect(handle);

  const replay = {
    operationId: 'op-1',
    targetId: paths.impId,
    signal: new AbortController().signal,
    params: buildBootParams(
      {
        vmId: handle.vmId,
        impId: paths.impId,
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid: null,
        arch: 'x86_64',
        kernelPath: '/k',
        systemDrivePath: '/s',
        hostname: 'dev',
        vcpus: 1,
        maxMemoryMib: 512,
        dns: [],
        isIdentityReset: false,
      },
      ctx.lease,
    ),
    undoRecord: null,
    writeUndo: () => Promise.resolve(),
  };

  const resolution = await step.resolve(replay);

  await step.undo(replay);

  expect([
    phase,
    resolution,
    stopped,
    readGroupRecord(paths),
    readFileSync(paths.disk, 'utf8'),
  ]).toStrictEqual([row.phase, 'fail', [42], null, 'keep']);
});

test('it configures a boot stored with no lease ID with the link and tap of the lease that its slot holds', async () => {
  const ctx = setupTest();

  const stored = {
    ...buildBootParams(
      {
        vmId: 'vm-1',
        impId: 'imp-1',
        slot: 1,
        cpu: { limit: null, weight: 100 },
        memoryMib: 512,
        jailUid: null,
        arch: 'x86_64',
        kernelPath: '/k',
        systemDrivePath: '/s',
        hostname: 'dev',
        vcpus: 1,
        maxMemoryMib: 512,
        dns: ['1.1.1.1'],
        isIdentityReset: false,
      },
      ctx.lease,
    ),
    leaseId: null,
    link: buildMockGuestLink({ ip: '10.66.0.42/30' }),
  };

  await ctx.runConfigure(stored);

  expect(ctx.configs.map((config) => ({ tap: config.tap, link: config.link }))).toStrictEqual([
    { tap: 'imp1', link: ctx.lease.link },
  ]);
});
