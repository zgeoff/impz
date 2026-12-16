import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import { IMPD_USER } from '../../platform/process/impd-user';
import { buildStubJails } from '../../test-utils/vm/build-stub-jails';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { startStubFirecrackerApi } from '../../test-utils/vm/start-stub-firecracker-api';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { createFirecrackerClient } from '../backends/firecracker/firecracker-client';
import { writeGroupRecord } from '../backends/firecracker/group-record';
import type { GroupRecord } from '../backends/firecracker/group-record';
import type { LaunchPlan } from '../backends/firecracker/types';
import { createVmRunner } from '../backends/firecracker/vm-runner';
import { buildFirecrackerHandle } from '../imps-contract/vm-handle';
import { createVmSteps } from './vm-steps';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'imp-vm-steps-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const findPaths = (impId: string) => buildTestVmPaths(dataDir, impId);
  const paths = findPaths('vm');

  mkdirSync(paths.runDir, { recursive: true });

  // The runner reads the VM state from the stub API. The process checks answer for a VM that lives,
  // so a test can play a VM that is gone.
  const createSteps = (probeAlive: () => boolean) =>
    createVmSteps({
      runner: {
        ...createVmRunner(buildStubJails().jails, {
          run: runCommand,
          spawn: Bun.spawn,
          readFile: readFileSync,
          fetch,
          createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
        }),
        probeVmAlive: probeAlive,
        readVmStartTicks: () => 0,
        readVmOwner: () => ({ uid: IMPD_USER.uid, cgroup: null }),
      },
      groups: createGroupIndex(dataDir),
      findVmPaths: findPaths,
      prepareLaunchPaths: findPaths,
      stateWaitMs: 50,
      clock: systemClock,
    });

  // the plans that reach the runner's launch, and the stand-in jail's view of what it was handed
  const createLaunchSteps = () => {
    const plans: LaunchPlan[] = [];
    const stubJails = buildStubJails();

    const steps = createVmSteps({
      clock: systemClock,
      runner: {
        ...createVmRunner(stubJails.jails, {
          run: runCommand,
          spawn: Bun.spawn,
          readFile: readFileSync,
          fetch,
        }),
        launch: (plan) => {
          plans.push(plan);

          return Promise.resolve({
            group: {
              impId: plan.paths.impId,
              vmId: plan.vmId,
              jailUid: null,
              vmm: { pid: 4242, startTicks: 0 },
              jailer: null,
              pageHandler: null,
              apiSocket: plan.paths.apiSocket,
            },
            timings: {},
          });
        },
      },
      groups: createGroupIndex(dataDir),
      findVmPaths: findPaths,
      prepareLaunchPaths: findPaths,
      stateWaitMs: 50,
    });

    return { steps, plans, paths: findPaths('vm') };
  };

  const writeGroup = (stage: GroupRecord['stage']) => {
    writeGroupRecord(paths, {
      impId: 'vm',
      vmId: 'v_phase',
      jailUid: null,
      vmm: { pid: 4242, startTicks: 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
      ...(stage !== undefined && { stage }),
    });

    return buildFirecrackerHandle('v_phase');
  };

  const startApi = (state: string) =>
    startStubFirecrackerApi(paths.apiSocket, {
      answers: { 'GET /': { status: 200, body: { state } } },
    });

  const startFailingApi = () =>
    startStubFirecrackerApi(paths.apiSocket, {
      answers: { 'GET /': { status: 500, body: { fault_message: 'not ready' } } },
    });

  return { createSteps, createLaunchSteps, writeGroup, startApi, startFailingApi };
}

test('#launch of a boot template restore passes the jail its files only as read-only files', async () => {
  const ctx = setupTest();
  const launching = ctx.createLaunchSteps();

  await launching.steps.launch({
    vmId: 'v_restored',
    impId: 'vm',
    firecrackerBin: '/usr/bin/firecracker',
    cgroup: null,
    jail: null,
    readOnlyFiles: ['/images/system.ext4', '/templates/shape-1/vmstate', '/templates/shape-1/mem'],
    hasPageHandler: false,
    purpose: 'restore',
    netns: 'imp-dev-3',
    template: {
      placeholderPath: '/templates/shape-1/placeholder.ext4',
      memFile: '/templates/shape-1/mem',
    },
  });

  expect(launching.plans).toStrictEqual([
    {
      vmId: 'v_restored',
      firecrackerBin: '/usr/bin/firecracker',
      cgroup: null,
      jail: null,
      readOnlyFiles: [
        '/images/system.ext4',
        '/templates/shape-1/vmstate',
        '/templates/shape-1/mem',
      ],
      hasPageHandler: false,
      purpose: 'restore',
      netns: 'imp-dev-3',
      template: {
        placeholderPath: '/templates/shape-1/placeholder.ext4',
        memFile: '/templates/shape-1/mem',
      },
      paths: launching.paths,
    },
  ]);
});

test('#launch of a wake passes the jail the memory files in the paths that it owns', async () => {
  const ctx = setupTest();
  const launching = ctx.createLaunchSteps();

  await launching.steps.launch({
    vmId: 'v_woken',
    impId: 'vm',
    firecrackerBin: '/usr/bin/firecracker',
    cgroup: null,
    jail: null,
    readOnlyFiles: ['/images/system.ext4'],
    hasPageHandler: false,
    purpose: 'wake',
    memory: { vmstate: '/artifacts/sl-1/vmstate', memFile: '/artifacts/sl-1/mem' },
  });

  expect(launching.plans.map((plan) => plan.paths)).toStrictEqual([
    {
      ...launching.paths,
      vmstate: '/artifacts/sl-1/vmstate',
      memFile: '/artifacts/sl-1/mem',
    },
  ]);
});

test.each([
  { phase: 'launched', state: 'Not started', stage: 'launched' },
  { phase: 'running', state: 'Running', stage: undefined },
  { phase: 'loaded', state: 'Paused', stage: 'loaded' },
  { phase: 'running', state: 'Running', stage: 'started' },
  { phase: 'paused', state: 'Paused', stage: 'paused' },
] as const)('#inspect returns $phase for a VM the API reports as $state', async (row) => {
  const ctx = setupTest();
  const handle = ctx.writeGroup(row.stage);

  ctx.startApi(row.state);

  const phase = await ctx.createSteps(() => true).inspect(handle);

  expect(phase).toBe(row.phase);
});

test('#inspect returns unresponsive for a live VM whose API gives no state', async () => {
  const ctx = setupTest();
  const handle = ctx.writeGroup('started');

  ctx.startFailingApi();

  const phase = await ctx.createSteps(() => true).inspect(handle);

  expect(phase).toBe('unresponsive');
});

test('#inspect returns gone for a group whose process no longer lives', async () => {
  const ctx = setupTest();
  const handle = ctx.writeGroup('started');

  ctx.startApi('Running');

  const phase = await ctx.createSteps(() => false).inspect(handle);

  expect(phase).toBe('gone');
});

test('#inspect returns gone for a VM whose process exits while the API gives no state', async () => {
  const ctx = setupTest();
  const handle = ctx.writeGroup('started');
  const probes = [true, false];

  ctx.startFailingApi();

  // the first probe finds the process alive, and the one after the wait finds it gone
  const phase = await ctx.createSteps(() => probes.shift() ?? false).inspect(handle);

  expect(phase).toBe('gone');
});

test('#inspect returns gone for a VM that no group names', async () => {
  const ctx = setupTest();

  const phase = await ctx.createSteps(() => true).inspect(buildFirecrackerHandle('v_unknown'));

  expect(phase).toBe('gone');
});
