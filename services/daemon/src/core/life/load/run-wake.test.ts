import { expect, onTestFinished, spyOn, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { FRAME_TYPES, PingSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { STUB_AGENT_VERSION, buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import { stopPid } from '../../../platform/process/read-stat-fields';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { createStubKsmExec } from '../../../test-utils/vm/create-stub-ksm-exec';
import { createTestVmOperations } from '../../../test-utils/vm/create-test-vm-operations';
import type { TestVmOperations } from '../../../test-utils/vm/create-test-vm-operations';
import { createTestVmRuntime } from '../../../test-utils/vm/create-test-vm-runtime';
import { buildStubFirecrackerArgv } from '../../../test-utils/vm/start-stub-firecracker';
import { writeStubUffdStats } from '../../../test-utils/vm/write-stub-uffd-stats';
import { buildJailerCommand } from '../../../vm/backends/firecracker/create-jails';
import { readGroupRecord, writeGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { probeProcessAlive } from '../../../vm/backends/firecracker/start-firecracker';
import { readHandlerState } from '../../../vm/backends/firecracker/start-uffd-handler';
import { VmSurvivedError } from '../../drivers/vm/vm-survived-error';
import { LeaseLostError } from '../leases/lease-lost-error';
import { UnusableMemoryError } from './unusable-memory-error';
import { WAKE_KIND, WakeParamsSchema } from './wake-params';

function setupTest(options: Parameters<typeof createTestVmRuntime>[0] = {}) {
  return createTestVmRuntime(options);
}

test('#wakeVM takes the cgroup that #setupCgroup made, and makes none of its own', async () => {
  const stub = buildStubCpuCgroups();
  const procsPaths: (string | undefined)[] = [];

  const ctx = setupTest({
    lease: { impId: 'dev', slot: 1 },
    runner: () => ({
      launch: (plan) => {
        procsPaths.push(plan.cgroup?.procsPath);

        return Promise.reject(new Error('stop here'));
      },
    }),
    cgroups: stub.cgroups,
    wake: { hasGrant: () => true },
  });

  const placement = {
    impId: 'dev',
    slot: 1,
    cpu: { limit: null, weight: 100 },
    memoryMib: 512,
    jailUid: null,
  };

  ctx.runtime.setupCgroup(placement);

  const [woken] = await Promise.allSettled([ctx.runtime.wakeVM(ctx.buildWake({ ...placement }))]);

  expect({ woken: woken.status, setups: stub.calls, procsPaths }).toStrictEqual({
    woken: 'rejected',
    setups: ['setup dev null/100', 'lift dev', 'limit dev'],
    procsPaths: ['/dev/null'],
  });
});

test('#wakeVM forgets the cgroup of a wake that failed', async () => {
  const ctx = setupTest({
    runner: () => ({ launch: () => Promise.reject(new Error('the jail is broken')) }),
    wake: { hasGrant: () => true },
  });

  const waking = ctx.runtime.wakeVM(ctx.buildWake({ vmId: 'v_wake' }));

  await expect(waking).rejects.toThrow('the jail is broken');

  expect(ctx.cgroupCalls).toStrictEqual(['forget v_wake']);
});

test('#wakeVM releases the mounts of a jail prepare that fails partway, and restores the limit', async () => {
  const ctx = setupTest({ wake: { hasGrant: () => true } });

  ctx.createImpDir('vm');

  const stub = buildStubJails({
    onNote: (note) => {
      ctx.limits.push(note);
    },
  });

  stub.refusePrepare(new Error('mount --rbind: no space'));

  await expect(
    ctx.createRuntime(stub.jails, {}).wakeVM(ctx.buildWake()),
  ).rejects.toThrowWithMessage(Error, 'mount --rbind: no space');

  expect(ctx.limits).toStrictEqual([
    'lifted',
    'prepare vm late=false disk=true',
    'release vm',
    'applied',
  ]);

  expect(ctx.ends).toStrictEqual([]);
});

test('#wakeVM throws the survivor that the release of a failed jail prepare finds, named for its group', async () => {
  const base = createTestVmOperations();
  const queued: string[] = [];

  // the wake's operation row holds the group ID that impd gave this wake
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

  const ctx = setupTest({ operations });

  ctx.createImpDir('vm');

  await base.seedSleepingImp('vm');

  const stub = buildStubJails();

  stub.refusePrepare(new Error('mount --rbind: no space'));
  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  const [operationId] = queued;

  invariant(operationId !== undefined);

  const wake = await base.readOperation(operationId);

  const params = WakeParamsSchema.parse(wake?.params);

  // impd records a survivor by its class, so a plain error with the same fields would not do
  invariant(error instanceof VmSurvivedError);

  expect(error).toMatchObject({ pid: 777, vmId: params.vmId });
});

test('#wakeVM starts a jailed VM through the merge wrapper, which runs the jailer outside the chroot', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const wrapper = createStubKsmExec(ctx.directoryPath);

  const command = buildJailerCommand({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: join(ctx.directoryPath, 'jail'),
    impId: 'vm',
    user: { uid: 900_000, gid: 900_000 },
    apiSocket: paths.apiSocket,
  });

  await expect(
    ctx
      .createRuntime(buildStubJails({ argv: command }).jails, {
        readFile: readFileSync,
        mergeWrapper: wrapper.path,
      })
      .wakeVM(ctx.buildWake()),
  ).rejects.toThrow('did not open its API socket');

  expect(wrapper.readArgv()).toStrictEqual([...command]);
});

test('#wakeVM loads the snapshot with dirty page tracking, so the next sleep takes a diff', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx.createRuntime(buildStubJails({ argv }).jails, {}).wakeVM(ctx.buildWake());

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true,"vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('#wakeVM waits 15 s for the agent of a resumed guest before it fails the wake', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const clock = createFakeClock();
  const runnerClock = { now: systemClock.now, sleep: systemClock.sleep };

  const runtime = ctx.createRuntime(buildStubJails({ argv }).jails, {
    clock: runnerClock,
    spawn: new Proxy(Bun.spawn, {
      apply(spawn, _, args: Parameters<typeof Bun.spawn>) {
        const child = spawn(...args);

        onTestFinished(async () => {
          child.kill('SIGKILL');

          await child.exited;
        });

        return child;
      },
    }),
  });

  const waitForGuest = runtime.wakes.waitForGuest;

  // Only the guest wait can skip time. The runner also waits for a real child to exit.
  const waiting = spyOn(runtime.wakes, 'waitForGuest').mockImplementation(async (plan) => {
    Object.assign(runnerClock, buildAdvancingClock(clock));

    try {
      return await waitForGuest(plan);
    } finally {
      Object.assign(runnerClock, systemClock);
    }
  });

  onTestFinished(() => {
    waiting.mockRestore();
  });

  await expect(runtime.wakeVM(ctx.buildWake())).rejects.toThrow(
    /^wake failed: agent did not answer within 15000 ms \(last error: /u,
  );

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  expect(clock.now()).toBeWithin(15_000, 15_100);
  expect(probeProcessAlive(pid, paths.apiSocket)).toBeFalse();
  expect(readGroupRecord(paths)).toBeNull();
});

test('#wakeVM removes the userfaultfd node of the jail after the load and before the seal', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['PATCH /vm'],
    }),
    onNote: (note) => {
      appendFileSync(ctx.logPath, `${note}\n`);
    },
  });

  const waking = ctx
    .createRuntime(stub.jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n').slice(1)).toStrictEqual([
    'GET /',
    'PUT /snapshot/load',
    'remove uffd device vm',
    'seal',
    'PATCH /vm',
    'release vm',
  ]);
});

test('#wakeVM loads a 2M snapshot through its page handler on 2 MiB pages, with no dirty page tracking', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, 'guest pages');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"Uffd","backend_path":"${paths.uffdSocket}"},"resume_vm":false,"huge_pages":"2M","vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);

  expect(handler.readStarts()).toStrictEqual([
    {
      options: { socket: paths.uffdSocket, uid: '900000', gid: '900000' },
      served: 'guest pages',
    },
  ]);
});

test('#wakeVM stops the page handler of a 2M wake that fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('#wakeVM names its group in the error when the jail cleanup of a failed wake finds a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVM names its group in the error when Firecracker exits early and the jail cleanup finds a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails({ argv: ['/bin/false'] });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVM returns the counts the page handler of a 2M wake made by the time the guest answers', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, 'guest pages');

  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {
      uffdHandlerBin: handler.path,
    })
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await waitFor(() => {
    expect(existsSync(paths.uffdPidFile)).toBeTrue();
  });

  const handlerPid = Number(readFileSync(paths.uffdPidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  // a Ping answers the resumed request too: both messages hold ok as field 1
  await startStubAgent(paths.vsockSocket, (socket) => {
    writeStubUffdStats(paths.uffdStatsFile, { faults: 57, blocks: 40, serveNs: 96_200_000 });

    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.1.0' }),
    );
  });

  const woke = await waking;

  const vmPid = readGroupRecord(paths)?.vmm?.pid;

  invariant(vmPid !== undefined);

  onTestFinished(() => {
    stopPid(vmPid);
  });

  expect(woke.vm.pageHandler).toStrictEqual({ faults: 57, blocks: 40, serveMs: 96 });
});

test('#wakeVM refuses a 2M snapshot with no page handler before it loads', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('IMP_HUGE_PAGES is off');

  expect(existsSync(ctx.logPath)).toBeFalse();
});

test('#wakeVM loads a 2M snapshot on host pages with dirty page tracking when it is asked for none', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake({ hugePages: 'None' }));

  await expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /',
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true,"huge_pages":"None","vsock_override":{"uds_path":"${paths.vsockSocket}"}}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('it reports the VM of a failed wake as recovered once the caller of the wake is gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const jail = { isBusy: true };

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['PATCH /vm'],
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

  await Promise.allSettled([runtime.wakeVM(ctx.buildWake({ vmId: 'v_wake' }))]);

  jail.isBusy = false;

  const [wake] = await ctx.operations.readOperationsOfKind(WAKE_KIND);

  invariant(wake);

  await runtime.runOperation(wake.id);

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: 'v_wake',
      kind: 'wake',
      how: 'lost',
      recovered: true,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('it reports the VM that exited before the wake socket opened', async () => {
  const ctx = setupTest();
  const stub = buildStubJails({ argv: ['/bin/false'] });

  ctx.createImpDir('vm');

  await expect(ctx.createRuntime(stub.jails, {}).wakeVM(ctx.buildWake())).rejects.toThrow(
    'did not open its API socket',
  );

  expect(ctx.ends).toStrictEqual([
    {
      impID: 'vm',
      vmID: expect.stringMatching(/^v_/u),
      kind: 'wake',
      how: 'lost',
      recovered: false,
      startedAtMs: expect.any(Number),
    },
  ]);
});

test('#wakeVM releases the processes of a launch that fails after its Firecracker exited', async () => {
  const calls: string[] = [];

  const ctx = setupTest({
    runner: (findPaths) => ({
      launch: (plan) => {
        const paths = findPaths('vm');

        writeGroupRecord(paths, {
          impId: 'vm',
          vmId: plan.vmId,
          jailUid: null,
          vmm: { pid: 999_999, startTicks: 0 },
          jailer: null,
          pageHandler: null,
          apiSocket: paths.apiSocket,
        });

        return Promise.reject(new Error('the page handler never answered'));
      },
      probeVmAlive: () => false,
      readVmStartTicks: () => null,
      releaseVm: () => {
        calls.push('release');

        return Promise.resolve();
      },
    }),
  });

  const waking = ctx.runtime.wakeVM(ctx.buildWake({ hugePages: '2M' }));

  await expect(waking).rejects.toThrow('wake failed: stubbed');

  expect(calls).toStrictEqual(['release']);
});

test('#wakeVM leaves no process and no group when its snapshot load fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PUT /snapshot/load'],
  });

  const error = await ctx
    .createRuntime(buildStubJails({ argv }).jails, {})
    .wakeVM(ctx.buildWake())
    .catch((error_: unknown) => error_);

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  expect(error).toMatchObject({ message: expect.stringMatching(/^wake failed: .*refused PUT/v) });
  expect(error).not.toBeInstanceOf(VmSurvivedError);
  expect(probeProcessAlive(pid, paths.apiSocket)).toBeFalse();
  expect(readGroupRecord(paths)).toBeNull();
  expect(ctx.limits).toStrictEqual(['lifted']);
});

test.each([
  {
    code: 'none',
    memory: 'none',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'none' },
    isMemoryKept: false,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'incompatible',
    memory: 'incompatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'no-room',
    memory: 'compatible',
    admission: { kind: 'no-room', detail: 'no room' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'no-room', detail: 'no room' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
    limits: ['lifted', 'memory lifted'],
  },
  {
    code: 'load-failed',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'fail',
    agentVersion: undefined,
    reason: { code: 'load-failed', detail: 'wake failed: no agent', isOomKill: false },
    isMemoryKept: true,
    wakes: 0,
    launches: 1,
    limits: ['lifted', 'memory lifted', 'lifted', 'applied'],
  },
  {
    code: 'wrong-guest',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: '0.0.0',
    reason: {
      code: 'wrong-guest',
      detail: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.0`,
    },
    isMemoryKept: false,
    wakes: 1,
    launches: 1,
    limits: ['lifted', 'memory lifted', 'lifted', 'applied'],
  },
] as const)(
  '#wakeVM boots fresh under boot with a $code fallback, and launches a restore only when it must',
  async (row) => {
    const fake = buildStubVmm();

    const ctx = setupTest({
      runner: () => fake.startGeneration(),
      wake: { hasGrant: () => true, probeMemoryKept: () => Promise.resolve(row.isMemoryKept) },
    });

    await ctx.sleepVM();

    fake.queue('wake', row.wake);

    const outcome = await ctx.runtime.wakeVM(
      ctx.buildWake({
        onUnusableMemory: 'boot',
        memory: ctx.memories[row.memory],
        admission: row.admission,
        expectedAgentVersion: row.agentVersion,
      }),
    );

    expect(outcome).toStrictEqual({
      kind: 'booted',
      vm: ctx.freshVm,
      fallback: { reason: row.reason, atMs: expect.any(Number), isMemoryKept: row.isMemoryKept },
    });

    expect(ctx.freshBoots).toStrictEqual([
      { reason: row.reason, atMs: expect.any(Number), isMemoryKept: row.isMemoryKept },
    ]);

    expect({
      launches: fake.wakePlans.length,
      wakes: fake.wakes.length,
      limits: ctx.limits,
    }).toStrictEqual({
      launches: row.launches,
      wakes: row.wakes,
      limits: [...row.limits],
    });
  },
);

test.each([
  {
    code: 'none',
    memory: 'none',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'none' },
    isMemoryKept: false,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'incompatible',
    memory: 'incompatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'no-room',
    memory: 'compatible',
    admission: { kind: 'no-room', detail: 'no room' },
    wake: 'ok',
    agentVersion: undefined,
    reason: { code: 'no-room', detail: 'no room' },
    isMemoryKept: true,
    wakes: 0,
    launches: 0,
  },
  {
    code: 'load-failed',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'fail',
    agentVersion: undefined,
    reason: { code: 'load-failed', detail: 'wake failed: no agent', isOomKill: false },
    isMemoryKept: true,
    wakes: 0,
    launches: 1,
  },
  {
    code: 'wrong-guest',
    memory: 'compatible',
    admission: { kind: 'admitted' },
    wake: 'ok',
    agentVersion: '0.0.0',
    reason: {
      code: 'wrong-guest',
      detail: `the agent answered as ${STUB_AGENT_VERSION}, not 0.0.0`,
    },
    isMemoryKept: false,
    wakes: 1,
    launches: 1,
  },
] as const)(
  '#wakeVM throws UnusableMemoryError with a $code reason under fail, and boots nothing',
  async (row) => {
    const fake = buildStubVmm();

    const ctx = setupTest({
      runner: () => fake.startGeneration(),
      wake: { probeMemoryKept: () => Promise.resolve(row.isMemoryKept) },
    });

    await ctx.sleepVM();

    fake.queue('wake', row.wake);

    const error = await ctx.runtime
      .wakeVM(
        ctx.buildWake({
          onUnusableMemory: 'fail',
          memory: ctx.memories[row.memory],
          admission: row.admission,
          expectedAgentVersion: row.agentVersion,
        }),
      )
      .catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(UnusableMemoryError);

    expect(error).toMatchObject({
      fallback: { reason: row.reason, isMemoryKept: row.isMemoryKept },
    });

    expect({
      boots: ctx.freshBoots,
      launches: fake.wakePlans.length,
      wakes: fake.wakes.length,
    }).toStrictEqual({
      boots: [],
      launches: row.launches,
      wakes: row.wakes,
    });
  },
);

test.each([
  {
    failure: 'PUT /snapshot/load',
    detail:
      'wake failed: firecracker PUT /snapshot/load: 400 {"fault_message":"refused PUT /snapshot/load"}',
    isMemoryKept: true,
  },
  {
    failure: 'PATCH /vm',
    detail: 'wake failed: firecracker PATCH /vm: 400 {"fault_message":"refused PATCH /vm"}',
    isMemoryKept: false,
  },
] as const)(
  '#wakeVM reports the memory kept $isMemoryKept when the load fails at $failure',
  async (row) => {
    const ctx = setupTest({ wake: { probeMemoryKept: () => Promise.resolve(row.isMemoryKept) } });
    const paths = ctx.createImpDir('vm');

    mkdirSync(paths.snapshotDir, { recursive: true });
    writeFileSync(paths.memFile, '');

    const argv = buildStubFirecrackerArgv({
      apiSocket: paths.apiSocket,
      logPath: ctx.logPath,
      failures: [row.failure],
    });

    const outcome = await ctx
      .createRuntime(buildStubJails({ argv }).jails, {})
      .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }));

    expect(outcome).toStrictEqual({
      kind: 'booted',
      vm: ctx.freshVm,
      fallback: {
        reason: { code: 'load-failed', detail: row.detail, isOomKill: false },
        atMs: expect.any(Number),
        isMemoryKept: row.isMemoryKept,
      },
    });
  },
);

test('#wakeVM reports the memory gone when the fresh boot takes it', async () => {
  const ctx = setupTest({
    onFreshBoot: (findPaths) => {
      rmSync(findPaths('vm').memFile);
    },
  });

  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const outcome = await ctx.runtime.wakeVM(
    ctx.buildWake({ onUnusableMemory: 'boot', memory: ctx.memories.incompatible }),
  );

  expect(outcome).toStrictEqual({
    kind: 'booted',
    vm: ctx.freshVm,
    fallback: {
      reason: { code: 'incompatible', part: 'vmmVersion', was: 'v0.0.1', now: 'v1.20.0' },
      atMs: expect.any(Number),
      isMemoryKept: false,
    },
  });
});

test('#wakeVM never boots fresh when a process of the failed wake survives', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM never boots fresh when the cleanup error of the failed wake wraps a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(
    new Error('release failed', {
      cause: new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes', 'v_survivor'),
    }),
  );

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toMatchObject({ name: 'VmSurvivedError', pid: 777 });
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM never boots fresh when a survivor sits nine causes deep in the cleanup error', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  const wrapped = Array.from({ length: 9 }).reduce<Error>(
    (cause) => new Error('release failed', { cause }),
    new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes', 'v_survivor'),
  );

  stub.refuseRelease(wrapped);

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toMatchObject({ name: 'VmSurvivedError', pid: 777 });
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM fails as a survivor, and boots nothing fresh, when the stop of the failed wake fails', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  const stub = buildStubJails({ argv });

  stub.refuseRelease(new Error('release failed'));

  const error = await ctx
    .createRuntime(stub.jails, {})
    .wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }))
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(ctx.freshBoots).toBeEmpty();
});

test('#wakeVM boots fresh when the log of a failed wake cannot be read, since its undo stopped the VM', async () => {
  const stubRunner = buildStubVmm().startGeneration();

  const ctx = setupTest({
    runner: () => ({
      ...stubRunner,
      loadMemory: () => Promise.reject(new Error('the snapshot load was refused')),
      describeFailure: () => {
        throw new Error('the failure log cannot be read');
      },
    }),
  });

  ctx.createImpDir('vm');

  const outcome = await ctx.runtime.wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' }));

  expect(outcome).toMatchObject({
    kind: 'booted',
    fallback: { reason: { code: 'load-failed', detail: 'the failure log cannot be read' } },
  });
});

test('#wakeVM commits the imp as running in the step that sees its guest answer', async () => {
  const fake = buildStubVmm();
  const operations = createTestVmOperations();
  const ctx = setupTest({ runner: () => fake.startGeneration(), operations });

  await ctx.sleepVM();
  await operations.seedSleepingImp('vm');
  await ctx.runtime.wakeVM(ctx.buildWake());

  const imp = await operations.readImp('vm');

  expect(imp?.state).toBe('running');
});

test('#wakeVM fails with a lease error, and boots nothing fresh, when a step cannot read its lease', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  ctx.leaseRead.failure = new Error('database is locked');

  const [woken] = await Promise.allSettled([
    ctx.runtime.wakeVM(ctx.buildWake({ onUnusableMemory: 'boot' })),
  ]);

  expect(woken).toMatchObject({ status: 'rejected', reason: expect.any(LeaseLostError) });
  expect(ctx.freshBoots).toStrictEqual([]);
});

test('#wakeVM boots fresh when its lease setup fails, as it did when the launch set the network up', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const outcome = await ctx.runtime.wakeVM(
    ctx.buildWake({
      onUnusableMemory: 'boot',
      setUpLease: () => Promise.reject(new Error('cannot create tap imp3')),
    }),
  );

  expect(outcome).toStrictEqual({
    kind: 'booted',
    vm: ctx.freshVm,
    fallback: {
      reason: { code: 'load-failed', detail: 'cannot create tap imp3', isOomKill: false },
      atMs: expect.any(Number),
      isMemoryKept: false,
    },
  });
});

test('#wakeVM sets no lease up for a wake with no memory to restore', async () => {
  const calls: string[] = [];
  const ctx = setupTest();

  await ctx.runtime.wakeVM(
    ctx.buildWake({
      onUnusableMemory: 'boot',
      memory: undefined,
      memoryFiles: undefined,
      setUpLease: () => {
        calls.push('set up lease');

        return Promise.resolve(ctx.lease);
      },
    }),
  );

  expect(calls).toStrictEqual([]);
});
