import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { systemClock } from '@zgeoff/std';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import { createVmSteps } from '../../drivers/vm/create-vm-steps';
import { IMPD_USER } from '../../platform/process/impd-user';
import { readStartTicks, stopPid } from '../../platform/process/read-stat-fields';
import { VM_DEADLINES } from '../../platform/process/vm-deadlines';
import { buildStubJails } from '../../test-utils/vm/build-stub-jails';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import {
  buildStubFirecrackerArgv,
  startStubFirecracker,
} from '../../test-utils/vm/start-stub-firecracker';
import { startStubFirecrackerApi } from '../../test-utils/vm/start-stub-firecracker-api';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { createFirecrackerClient } from '../backends/firecracker/firecracker-client';
import { readGroupRecord, writeGroupRecord } from '../backends/firecracker/group-record';
import type { GroupRecord } from '../backends/firecracker/group-record';
import type { LaunchPlan } from '../backends/firecracker/types';
import type { VmRunnerOptions } from '../backends/firecracker/vm-runner';
import { createVmRunner } from '../backends/firecracker/vm-runner';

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
  const createSteps = (probeAlive: () => boolean, readTicks: () => number | null = () => 0) =>
    createVmSteps({
      dataDir,
      runner: {
        ...createVmRunner(buildStubJails().jails, {
          run: runCommand,
          spawn: Bun.spawn,
          readFile: readFileSync,
          fetch,
          createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
        }),
        probeVmAlive: probeAlive,
        readVmStartTicks: readTicks,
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
      dataDir,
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

  const writeGroup = (stage: GroupRecord['stage'], vmId = 'v_phase') => {
    writeGroupRecord(paths, {
      impId: 'vm',
      vmId,
      jailUid: null,
      vmm: { pid: 4242, startTicks: 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
      ...(stage !== undefined && { stage }),
    });

    return buildFirecrackerHandle(vmId);
  };

  const writeLegacyPid = (
    pid = 42,
    cmdline = `firecracker-old\0--api-sock\0${paths.apiSocket}\0`,
  ) => {
    const procRoot = join(paths.directory, 'proc');
    const entry = join(procRoot, String(pid));

    mkdirSync(entry, { recursive: true });
    writeFileSync(paths.pidFile, `${String(pid)}\n`);

    writeFileSync(
      join(entry, 'stat'),
      `${String(pid)} (firecracker-old) S 1 ${'0 '.repeat(17)}5150 0`,
    );

    writeFileSync(join(entry, 'cmdline'), cmdline);

    return procRoot;
  };

  const writeLegacyGroup = (vmId: string) => {
    writeGroupRecord(paths, {
      impId: paths.impId,
      vmId,
      jailUid: null,
      vmm: null,
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });
  };

  const startApi = (state: string) =>
    startStubFirecrackerApi(paths.apiSocket, {
      answers: { 'GET /': { status: 200, body: { state } } },
    });

  const startFailingApi = () =>
    startStubFirecrackerApi(paths.apiSocket, {
      answers: { 'GET /': { status: 500, body: { fault_message: 'not ready' } } },
    });

  const createStopSteps = (
    jails = buildStubJails().jails,
    options: Partial<Pick<VmRunnerOptions, 'clock' | 'procRoot' | 'spawn'>> = {},
  ) => {
    const groups = createGroupIndex(dataDir);

    return createVmSteps({
      dataDir,
      runner: createVmRunner(jails, {
        run: runCommand,
        spawn: Bun.spawn,
        readFile: readFileSync,
        fetch,
        groups,
        ...options,
      }),
      groups,
      findVmPaths: findPaths,
      prepareLaunchPaths: findPaths,
      clock: options.clock ?? systemClock,
    });
  };

  const launchVm = async (onRelease?: () => void) => {
    const stub = buildStubJails({
      argv: buildStubFirecrackerArgv({
        apiSocket: paths.apiSocket,
        logPath: join(dataDir, 'tracked.log'),
      }),
      onNote: (note) => {
        if (note.startsWith('release ')) {
          onRelease?.();
        }
      },
    });

    const steps = createStopSteps(stub.jails);
    const handle = buildFirecrackerHandle('v_tracked');

    await steps.launch({
      vmId: handle.vmId,
      impId: 'vm',
      purpose: 'boot',
      firecrackerBin: 'firecracker',
      jail: { uid: 900_000, gid: 900_000 },
      cgroup: null,
      readOnlyFiles: [],
      hasPageHandler: false,
    });

    const vm = readGroupRecord(paths)?.vmm;

    onTestFinished(() => {
      if (vm && readStartTicks(vm.pid) === vm.startTicks) {
        stopPid(vm.pid);
      }
    });

    return { steps, handle };
  };

  const startVm = async () => {
    const child = await startStubFirecracker({
      apiSocket: paths.apiSocket,
      logPath: join(dataDir, 'vm.log'),
    });

    writeGroupRecord(paths, {
      impId: 'vm',
      vmId: 'v_live',
      jailUid: null,
      vmm: { pid: child.pid, startTicks: readStartTicks(child.pid) ?? 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });

    return { ...child, handle: buildFirecrackerHandle('v_live') };
  };

  const createAdoptedSteps = (pid: number, status: number | null) => {
    const procRoot = join(dataDir, 'proc');
    const directory = join(procRoot, String(pid));

    mkdirSync(directory, { recursive: true });

    for (const file of ['stat', 'cmdline', 'status', 'cgroup']) {
      const contents = readFileSync(join('/proc', String(pid), file));

      writeFileSync(join(directory, file), contents);
    }

    const stat = join(directory, 'stat');
    const fields = readFileSync(stat, 'utf8').split(' ');

    return createStopSteps(buildStubJails().jails, {
      procRoot,
      clock: {
        now: () => {
          if (status === null) {
            rmSync(stat, { force: true });
          } else {
            fields[2] = 'Z';
            fields[51] = String(status);

            writeFileSync(stat, fields.join(' '));
          }

          return systemClock.now();
        },
        sleep: systemClock.sleep,
      },
    });
  };

  return {
    createAdoptedSteps,
    launchVm,
    createSteps,
    createLaunchSteps,
    writeGroup,
    writeLegacyPid,
    writeLegacyGroup,
    startApi,
    startFailingApi,
    paths,
    createStopSteps,
    startVm,
    stopOptions: { isGraceful: false, keepOutcome: true },
  };
}

test('it keeps evidence of a confirmed stop when a new runner repeats it', async () => {
  const ctx = setupTest();

  const vm = await ctx.launchVm();

  await vm.steps.stop(vm.handle, ctx.stopOptions);
  await ctx.createStopSteps().stop(vm.handle, ctx.stopOptions);

  expect(readGroupRecord(ctx.paths)).toMatchObject({ vmId: vm.handle.vmId, stopped: true });
});

test.each([
  { status: 9, stopped: true },
  { status: 27 * 256, stopped: undefined },
  { status: 137 * 256, stopped: undefined },
  { status: null, stopped: undefined },
])(
  'it checks the exit status of an adopted VM after accepting the signal ($status)',
  async (row) => {
    const ctx = setupTest();

    const vm = await ctx.startVm();

    const steps = ctx.createAdoptedSteps(vm.pid, row.status);

    await steps.stop(vm.handle, ctx.stopOptions);

    await vm.exited;

    const record = readGroupRecord(ctx.paths);

    expect([record?.vmId, record?.stopped]).toStrictEqual([vm.handle.vmId, row.stopped]);
  },
);

test('it keeps a graceful shutdown out of the forced stop record even when the guest cannot answer', async () => {
  const ctx = setupTest();

  const vm = await ctx.launchVm();

  await vm.steps.stop(vm.handle, { isGraceful: true, keepOutcome: true });

  const record = readGroupRecord(ctx.paths);

  expect([record?.vmId, record?.stopped]).toStrictEqual([vm.handle.vmId, undefined]);
});

test('it records no deliberate stop for a VM already gone', async () => {
  const ctx = setupTest();

  const vm = await ctx.startVm();

  stopPid(vm.pid);

  await vm.exited;

  await ctx.createStopSteps().stop(vm.handle, ctx.stopOptions);

  expect(readGroupRecord(ctx.paths)).toMatchObject({ vmId: vm.handle.vmId });
  expect(readGroupRecord(ctx.paths)?.stopped).toBeUndefined();
});

test('it leaves the replacement group untouched when the old jail finishes releasing', async () => {
  const ctx = setupTest();

  const vm = await ctx.launchVm(() => {
    ctx.writeGroup('started', 'v_replacement');
  });

  await vm.steps.stop(vm.handle, ctx.stopOptions);
  await ctx.createStopSteps().stop(vm.handle, ctx.stopOptions);

  const record = readGroupRecord(ctx.paths);

  expect([record?.vmId, record?.stopped]).toStrictEqual(['v_replacement', undefined]);
});

test('it records no deliberate stop on a refused jail release', async () => {
  const ctx = setupTest();

  const vm = await ctx.startVm();

  const stub = buildStubJails();

  stub.refuseRelease(new Error('the jail is busy'));

  await expect(ctx.createStopSteps(stub.jails).stop(vm.handle, ctx.stopOptions)).rejects.toThrow(
    'the jail is busy',
  );

  await vm.exited;

  const record = readGroupRecord(ctx.paths);

  expect([record?.vmId, record?.stopped]).toStrictEqual([vm.handle.vmId, undefined]);
});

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
  { group: 'missing', vmId: 'v_new', records: [], cmdline: undefined },
  { group: 'pending', vmId: 'v_new', records: ['v_old'], cmdline: undefined },
  { group: 'pending', vmId: 'v_old', records: ['v_old'], cmdline: undefined },
  { group: 'missing (argv empty)', vmId: 'v_new', records: [], cmdline: '' },
  { group: 'pending (argv empty)', vmId: 'v_new', records: ['v_old'], cmdline: '' },
])(
  '#launch refuses $vmId on a live legacy PID after the Firecracker binary changes with a $group record',
  async (row) => {
    const ctx = setupTest();
    const procRoot = ctx.writeLegacyPid(42, row.cmdline);

    const steps = ctx.createStopSteps(buildStubJails().jails, {
      procRoot,
      spawn: () => {
        throw new Error('a second launch attempted to spawn');
      },
    });

    for (const vmId of row.records) {
      ctx.writeLegacyGroup(vmId);
    }

    await expect(
      steps.launch({
        vmId: row.vmId,
        impId: 'vm',
        purpose: 'boot',
        firecrackerBin: '/opt/firecracker-new',
        jail: null,
        cgroup: null,
        readOnlyFiles: [],
        hasPageHandler: false,
      }),
    ).rejects.toMatchObject({
      name: 'VmSurvivedError',
      message: 'the disk is still in use',
      pid: 42,
    });

    expect(readFileSync(ctx.paths.pidFile, 'utf8')).toBe('42\n');
  },
);

test.each(['curl', ''])(
  '#launch reaches spawn when a socket client with argv[0] %j holds the legacy PID',
  async (program) => {
    const ctx = setupTest();
    const procRoot = ctx.writeLegacyPid(42, `${program}\0--unix-socket\0${ctx.paths.apiSocket}\0`);

    const steps = ctx.createStopSteps(buildStubJails().jails, {
      procRoot,
      spawn: () => {
        throw new Error('launch reached spawn');
      },
    });

    await expect(
      steps.launch({
        vmId: 'v_new',
        impId: 'vm',
        purpose: 'boot',
        firecrackerBin: '/opt/firecracker-new',
        jail: null,
        cgroup: null,
        readOnlyFiles: [],
        hasPageHandler: false,
      }),
    ).rejects.toThrow('launch reached spawn');
  },
);

test.each([
  { argv: 'names the socket with an old executable', cmdline: undefined },
  { argv: 'is empty during exec', cmdline: '' },
])(
  '#stop preserves a legacy group when its PID file points to a process whose argv $argv',
  async (row) => {
    const ctx = setupTest();
    const procRoot = ctx.writeLegacyPid(42, row.cmdline);
    const stub = buildStubJails();
    const steps = ctx.createStopSteps(stub.jails, { procRoot });

    ctx.writeLegacyGroup('v_old');

    await expect(
      steps.stop(buildFirecrackerHandle('v_old'), { isGraceful: false }),
    ).rejects.toMatchObject({
      name: 'VmSurvivedError',
      pid: 42,
      vmId: 'v_old',
    });

    expect([
      stub.notes,
      readGroupRecord(ctx.paths)?.vmId,
      readFileSync(ctx.paths.pidFile, 'utf8'),
    ]).toStrictEqual([[], 'v_old', '42\n']);
  },
);

test.each(['curl', ''])(
  '#stop releases a legacy group when a socket client with argv[0] %j recycles its PID',
  async (program) => {
    const ctx = setupTest();
    const client = Bun.spawn(['sh', '-c', 'read -r line'], { stdin: 'pipe' });

    onTestFinished(async () => {
      await client.stdin.end();

      await client.exited;
    });

    const procRoot = ctx.writeLegacyPid(client.pid);
    const procEntry = join(procRoot, String(client.pid));
    const stub = buildStubJails();
    const steps = ctx.createStopSteps(stub.jails, { procRoot });

    ctx.writeLegacyGroup('v_old');

    writeFileSync(
      join(procEntry, 'stat'),
      `${String(client.pid)} (curl) S 1 ${'0 '.repeat(17)}5151 0`,
    );

    writeFileSync(
      join(procEntry, 'cmdline'),
      `${program}\0--unix-socket\0${ctx.paths.apiSocket}\0http://localhost/\0`,
    );

    await steps.stop(buildFirecrackerHandle('v_old'), { isGraceful: false });

    expect([stub.notes, client.exitCode, client.signalCode]).toStrictEqual([
      ['release vm'],
      null,
      null,
    ]);
  },
);

test.each([
  { change: 'argv remains hidden at the deadline', startTicks: 0, hasSocket: false },
  { change: 'a replacement PID names the socket', startTicks: 1, hasSocket: true },
])('#stop keeps the group and disk when $change', async (row) => {
  const ctx = setupTest();
  const handle = ctx.writeGroup(undefined);
  const procRoot = join(ctx.paths.directory, 'proc');
  const procEntry = join(procRoot, '4242');
  const stub = buildStubJails();

  mkdirSync(procEntry, { recursive: true });
  writeFileSync(join(procEntry, 'stat'), `4242 (firecracker) S 1 ${'0 '.repeat(17)}0 0`);
  writeFileSync(join(procEntry, 'cmdline'), '');

  let nowMs = 0;

  const steps = ctx.createStopSteps(stub.jails, {
    procRoot,
    clock: {
      now: () => nowMs,
      sleep: () => {
        nowMs = VM_DEADLINES.launchMs;

        writeFileSync(
          join(procEntry, 'stat'),
          `4242 (firecracker) S 1 ${'0 '.repeat(17)}${String(row.startTicks)} 0`,
        );

        const argv = row.hasSocket ? `firecracker\0--api-sock\0${ctx.paths.apiSocket}\0` : '';

        writeFileSync(join(procEntry, 'cmdline'), argv);

        return Promise.resolve();
      },
    },
  });

  await expect(steps.stop(handle, { isGraceful: false })).rejects.toMatchObject({
    name: 'VmSurvivedError',
    pid: 4242,
    vmId: handle.vmId,
  });

  expect([nowMs, stub.notes, readGroupRecord(ctx.paths)?.vmm]).toStrictEqual([
    VM_DEADLINES.launchMs,
    [],
    { pid: 4242, startTicks: 0 },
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

  const phase = await ctx
    .createSteps(
      () => false,
      () => null,
    )
    .inspect(handle);

  expect(phase).toBe('gone');
});

test('#inspect returns gone for a VM whose process exits while the API gives no state', async () => {
  const ctx = setupTest();
  const handle = ctx.writeGroup('started');
  const probes = [true, false];
  const ticks = [0];

  ctx.startFailingApi();

  // The process exits between the first identity check and the one after the API wait.
  const phase = await ctx
    .createSteps(
      () => probes.shift() ?? false,
      () => ticks.shift() ?? null,
    )
    .inspect(handle);

  expect(phase).toBe('gone');
});

test('#inspect returns gone for a VM that no group names', async () => {
  const ctx = setupTest();

  const phase = await ctx.createSteps(() => true).inspect(buildFirecrackerHandle('v_unknown'));

  expect(phase).toBe('gone');
});
