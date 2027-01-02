import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create } from '@bufbuild/protobuf';
import { FRAME_TYPES, PingSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { runCommand } from '@impz/process-bun';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { ABSENT_PID } from '../../../test-utils/vm/absent-pid';
import { buildMockTemplateBuildPlan } from '../../../test-utils/vm/build-mock-template-build-plan';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { makeRecordingFirecrackerClient } from '../../../test-utils/vm/make-recording-firecracker-client';
import {
  buildStubFirecrackerArgv,
  startStubFirecracker,
} from '../../../test-utils/vm/start-stub-firecracker';
import { startStubFirecrackerApi } from '../../../test-utils/vm/start-stub-firecracker-api';
import { sendPing } from '../../agent-client/send-agent-request';
import { createGroupIndex } from './create-group-index';
import { createFirecrackerClient } from './firecracker-client';
import { readGroupRecord, writeGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';
import { probeProcessAlive } from './start-firecracker';
import { readHandlerState, startUffdHandler } from './start-uffd-handler';
import { createVmRunner } from './vm-runner';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-vm-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const createImpDir = (impId: string) => {
    const paths = buildTestVmPaths(directory, impId);

    mkdirSync(paths.runDir, { recursive: true });
    writeFileSync(paths.disk, '');

    return paths;
  };

  return { directoryPath: directory, createImpDir, logPath: join(directory, 'calls.log') };
}

test('#readGuestUptimeMs asks the agent with a 250 ms deadline', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const ping = mock(() =>
    Promise.resolve(create(PingSchema, { ok: true, version: '0.1.0', uptimeMs: 1350 })),
  );

  const uptime = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    sendUptimePing: ping,
  }).readGuestUptimeMs(paths);

  expect(uptime).toBe(1350);
  expect(ping).toHaveBeenCalledWith(expect.toBeObject(), 250);
});

test('#readGuestUptimeMs reads no uptime from an agent that does not answer by the deadline', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  await startStubAgent(paths.vsockSocket, () => {});

  const uptime = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    sendUptimePing: (vsockPath) => sendPing(vsockPath, 20),
  }).readGuestUptimeMs(paths);

  expect(uptime).toBeNull();
});

test('#readGuestUptimeMs reads no uptime from an agent that cannot read its clock', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  await startStubAgent(paths.vsockSocket, (socket) => {
    socket.end(
      encodeMessageFrame(FRAME_TYPES.response, PingSchema, { ok: true, version: '0.1.0' }),
    );
  });

  const uptime = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).readGuestUptimeMs(paths);

  expect(uptime).toBeNull();
});

test('#reidentifyGuest sends the identity and pings, and returns the boot ID of each answer', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const agent = await startTestGuest(paths.vsockSocket, { bootId: 'boot-0' });

  const reidentified = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).reidentifyGuest(paths, {
    claimId: 'claim-1',
    hostname: 'forked',
    machineId: 'ab'.repeat(16),
    isHostKeyReset: false,
    seed: new Uint8Array(64),
  });

  const bootId = agent.readBootId();

  expect(bootId).not.toBe('boot-0');

  expect([reidentified, agent.readClaims()]).toStrictEqual([
    { answeredBootId: bootId, pingedBootId: bootId },
    ['claim-1'],
  ]);
});

test('#readVmState reads the VM state from the API', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const state = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).readVmState(paths);

  expect(state).toBe('Running');
});

test('#readVmState asks Firecracker through the client the runner is given', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const sockets: string[] = [];

  await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runner = createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    createClient: (socketPath, timeouts) => {
      sockets.push(socketPath);

      return createFirecrackerClient(fetch, socketPath, timeouts);
    },
  });

  const state = await runner.readVmState(paths);

  expect(state).toBe('Running');
  expect(sockets).toStrictEqual([paths.apiSocket]);
});

test('#createTemplateVm builds a template through the client the runner is given', async () => {
  const ctx = setupTest();
  const calls: string[] = [];

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
  });

  const runner = createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    createClient: makeRecordingFirecrackerClient(calls),
  });

  const building = runner.createTemplateVm(plan);

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  expect(calls).toIncludeAllMembers([
    `${plan.paths.apiSocket} putMachineConfig`,
    `${plan.paths.apiSocket} instanceStart`,
    `${plan.paths.apiSocket} createSnapshot`,
  ]);
});

test('#claimParkedGuest patches the drive through the client the runner is given', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('i1');
  const calls: string[] = [];

  startStubFirecrackerApi(paths.apiSocket);

  await startTestGuest(paths.vsockSocket, { isParked: true });

  const runner = createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    createClient: makeRecordingFirecrackerClient(calls),
  });

  await runner.claimParkedGuest(
    {
      impId: 'i1',
      vmId: 'v1',
      jailUid: null,
      vmm: { pid: 1, startTicks: 0 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    },
    paths,
    {
      claim: {
        id: 'i1',
        hostname: 'alpha',
        ip: '10.100.0.2',
        gw: '10.100.0.1',
        ip6: null,
        gw6: null,
        dns: [],
        mac: '06:00:0a:64:00:02',
        seed: new Uint8Array(32),
        isIdentityReset: false,
      },
      diskPath: paths.disk,
      diskBytes: 0,
    },
  );

  expect(calls).toStrictEqual([`${paths.apiSocket} patchDrive`]);
});

test('#listVms lists the firecrackers in the /proc the runner is given', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(join(procRoot, '42'), { recursive: true });
  writeFileSync(join(procRoot, '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');
  writeFileSync(join(procRoot, '42', 'cmdline'), `firecracker\0--api-sock\0${paths.apiSocket}\0`);
  writeFileSync(join(procRoot, '42', 'status'), 'Uid:\t900002\t900002\t0\t0\n');
  writeFileSync(join(procRoot, '42', 'cgroup'), '0::/imps/vm\n');

  expect(
    createVmRunner(buildStubJails().jails, {
      run: runCommand,
      spawn: Bun.spawn,
      readFile: readFileSync,
      fetch,
      procRoot,
    }).listVms(),
  ).toStrictEqual([
    { pid: 42, apiSocket: paths.apiSocket, owner: { uid: 900_002, cgroup: '/imps/vm' } },
  ]);
});

test('#readVmState reads no state once the API is gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  stopPid(vm.pid);

  await vm.exited;

  const state = await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).readVmState(paths);

  expect(state).toBeNull();
});

test('#resumeVm seals the run dir, then patches the VM to resumed', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
  });

  const stub = buildStubJails();

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).resumeVm(vm.pid, paths);

  expect(stub.notes).toStrictEqual(['remove uffd device vm', 'seal']);
  expect(readFileSync(ctx.logPath, 'utf8')).toBe('PATCH /vm {"state":"Resumed"}\n');
});

test('#finishWake waits 15 s for the agent, so a guest that reads its memory file cold can answer', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const clock = createFakeClock();

  const finishing = createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    clock: buildAdvancingClock(clock),
  }).finishWake(paths);

  await expect(finishing).rejects.toThrow(/^agent did not answer within 15000 ms \(last error: /u);
});

test('#resumeVm kills a VM whose seal finds anything planted in run/, and never resumes it', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const stub = buildStubJails();

  stub.refuseSeal(
    new Error('jail vm: the VM left planted in run/; a VM that writes there is compromised'),
  );

  const failure = await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  })
    .resumeVm(vm.pid, paths)
    .catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);

  expect(failure).toHaveProperty(
    'message',
    expect.stringContaining('a VM that writes there is compromised'),
  );

  expect(existsSync(ctx.logPath)).toBeFalse();
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
  expect(stub.notes).toStrictEqual(['remove uffd device vm', 'seal', 'release vm']);
});

test('#stopVm releases the jail on a hard stop, as a checkpoint restore asks', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const stub = buildStubJails();

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).stopVm(vm.pid, paths, false);

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
  expect(stub.notes).toStrictEqual(['release vm']);
});

test('#stopVm leaves the page handler running when it stops a stray', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const stray = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).stopVm(stray.pid, paths, false, true);

  expect(readHandlerState(paths)).toStrictEqual({ state: 'alive', pid: handlerPid });
});

test('#stopVm stops the page handler that only the group record names, and returns once it has exited', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_one',
    jailUid: null,
    vmm: { pid: vm.pid, startTicks: readStartTicks(vm.pid) ?? 0 },
    jailer: null,
    pageHandler: { pid: handlerPid, startTicks: readStartTicks(handlerPid) ?? 0 },
    apiSocket: paths.apiSocket,
  });

  rmSync(paths.uffdPidFile);

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).stopVm(vm.pid, paths, false);

  expect(probeProcessAlive(handlerPid, paths.uffdSocket)).toBeFalse();
});

test('#stopVm leaves the group record of the VM it stops for the caller to remove', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const groups = createGroupIndex(ctx.directoryPath);

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_stopped',
    jailUid: null,
    vmm: { pid: vm.pid, startTicks: readStartTicks(vm.pid) ?? 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    groups,
  }).stopVm(vm.pid, paths, false);

  expect(readGroupRecord(paths)?.vmId).toBe('v_stopped');
});

test.each([true, false])(
  '#stopVm refuses a PID with the wrong start time (graceful %s)',
  async (graceful) => {
    const ctx = setupTest();
    const paths = ctx.createImpDir('vm');

    const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

    writeGroupRecord(paths, {
      impId: 'vm',
      vmId: 'v_previous',
      jailUid: null,
      vmm: { pid: vm.pid, startTicks: (readStartTicks(vm.pid) ?? 0) + 1 },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });

    const runner = createVmRunner(buildStubJails().jails, {
      run: runCommand,
      spawn: Bun.spawn,
      readFile: readFileSync,
      fetch,
    });

    await expect(runner.stopVm(vm.pid, paths, graceful)).rejects.toThrowWithMessage(
      VmSurvivedError,
      'the PID now belongs to a different process',
    );

    expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBe(true);
  },
);

test('#stopVm keeps the record and the jail of a running VM when the process it stops is another one', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();

  const stray = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  // A second stub would fail to bind the socket the stray holds, so the running VM is a process that
  // only names the socket in its arguments, which is all the liveness probe reads.
  const running = Bun.spawn(['sh', '-c', 'read -r line', '--api-sock', paths.apiSocket], {
    stdin: 'pipe',
    stdout: 'ignore',
    stderr: 'ignore',
  });

  onTestFinished(async () => {
    await running.stdin.end();

    await running.exited;
  });

  await waitFor(() => {
    expect(probeProcessAlive(running.pid, paths.apiSocket)).toBeTrue();
  });

  const record = {
    impId: 'vm',
    vmId: 'v_kept',
    jailUid: null,
    vmm: { pid: running.pid, startTicks: 1 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  writeGroupRecord(paths, record);

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).stopVm(stray.pid, paths, false);

  expect({ record: readGroupRecord(paths), notes: stub.notes }).toStrictEqual({
    record,
    notes: [],
  });
});

test('#stopVm keeps the record and the jail of a running VM when the process it stops is already gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(join(procRoot, '42'), { recursive: true });
  writeFileSync(join(procRoot, '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');
  writeFileSync(join(procRoot, '42', 'cmdline'), `firecracker\0--api-sock\0${paths.apiSocket}\0`);

  const record = {
    impId: 'vm',
    vmId: 'v_kept',
    jailUid: null,
    vmm: { pid: 42, startTicks: 1 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  writeGroupRecord(paths, record);

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot,
  }).stopVm(99, paths, false);

  expect({ record: readGroupRecord(paths), notes: stub.notes }).toStrictEqual({
    record,
    notes: [],
  });
});

test('#stopVm releases the mounts of a VM that is gone and leaves its record, when the process it stops is another one', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();

  mkdirSync(join(ctx.directoryPath, 'proc'));

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_dead',
    jailUid: null,
    vmm: { pid: 42, startTicks: 1 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot: join(ctx.directoryPath, 'proc'),
  }).stopVm(99, paths, false);

  expect({ exists: existsSync(paths.groupFile), notes: stub.notes }).toStrictEqual({
    exists: true,
    notes: ['release vm'],
  });
});

test('#isVmAlive reads the liveness of a VM from the given /proc', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'proc', '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    `firecracker\0--api-sock\0${paths.apiSocket}\0`,
  );

  const runner = createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot: join(ctx.directoryPath, 'proc'),
  });

  expect(runner.probeVmAlive(42, paths)).toBeTrue();
});

test('#stopVm only releases the jail of a VM the given /proc shows gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();

  mkdirSync(join(ctx.directoryPath, 'proc'));

  await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot: join(ctx.directoryPath, 'proc'),
  }).stopVm(42, paths, true);

  expect(stub.notes).toStrictEqual(['release vm']);
});

test('#stopVm waits for identity again when exec hides argv and the recorded VM exits', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();
  const procRoot = join(ctx.directoryPath, 'proc');
  const entry = join(procRoot, String(ABSENT_PID));

  mkdirSync(entry, { recursive: true });

  writeFileSync(
    join(entry, 'stat'),
    `${String(ABSENT_PID)} (firecracker) S 1 ${'0 '.repeat(17)}5150 0`,
  );

  writeFileSync(join(entry, 'cmdline'), '');

  writeGroupRecord(paths, {
    impId: 'vm',
    vmId: 'v_exec',
    jailUid: null,
    vmm: { pid: ABSENT_PID, startTicks: 5150 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  const outcome = await createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot,
    clock: {
      now: () => 0,
      sleep: () => {
        rmSync(entry, { recursive: true });

        return Promise.resolve();
      },
    },
  }).stopVm(ABSENT_PID, paths, false);

  expect([outcome, stub.notes]).toStrictEqual(['gone', ['release vm']]);
});

test('#releaseVm stops the page handler of a VM whose process is already gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).releaseVm(paths);

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('#watchUffdHandler stops a VM whose page handler dies', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  writeFileSync(join(ctx.directoryPath, 'mem'), '');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: join(ctx.directoryPath, 'mem'),
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).watchUffdHandler(vm.pid, paths);

  process.kill(handlerPid, 'SIGKILL');

  await expect(vm.exited).resolves.not.toBe(0);
});

test('#resume only reads the state of a group with no stage whose VM runs', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const api = startStubFirecrackerApi(paths.apiSocket, {
    answers: { 'GET /': { status: 200, body: { state: 'Running' } } },
  });

  const record: GroupRecord = {
    impId: 'vm',
    vmId: 'v_resume',
    jailUid: null,
    vmm: { pid: 4242, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  writeGroupRecord(paths, record);

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    groups: createGroupIndex(ctx.directoryPath),
    createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
  }).resume(record, paths);

  expect(api.calls.map((call) => `${call.method} ${call.path}`)).toStrictEqual(['GET /']);
});

test('#resume starts a launched VM', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const api = startStubFirecrackerApi(paths.apiSocket, {
    answers: { 'GET /': { status: 200, body: { state: 'Not started' } } },
  });

  const record: GroupRecord = {
    impId: 'vm',
    vmId: 'v_resume',
    jailUid: null,
    vmm: { pid: 4242, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stage: 'launched',
  };

  writeGroupRecord(paths, record);

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    groups: createGroupIndex(ctx.directoryPath),
    createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
  }).resume(record, paths);

  expect(api.calls.map((call) => `${call.method} ${call.path}`)).toStrictEqual([
    'GET /',
    'PUT /actions',
  ]);
});

test('#resume resumes a launched group whose load landed before its stage did', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const api = startStubFirecrackerApi(paths.apiSocket, {
    answers: { 'GET /': { status: 200, body: { state: 'Paused' } } },
  });

  const record: GroupRecord = {
    impId: 'vm',
    vmId: 'v_resume',
    jailUid: null,
    vmm: { pid: 4242, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
    stage: 'launched',
  };

  writeGroupRecord(paths, record);

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    groups: createGroupIndex(ctx.directoryPath),
    createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
  }).resume(record, paths);

  expect(api.calls.map((call) => `${call.method} ${call.path}`)).toStrictEqual([
    'GET /',
    'PATCH /vm',
  ]);
});

test('#resume starts a group with no stage whose VM was never started', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const api = startStubFirecrackerApi(paths.apiSocket, {
    answers: { 'GET /': { status: 200, body: { state: 'Not started' } } },
  });

  const record: GroupRecord = {
    impId: 'vm',
    vmId: 'v_resume',
    jailUid: null,
    vmm: { pid: 4242, startTicks: 0 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  writeGroupRecord(paths, record);

  await createVmRunner(buildStubJails().jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    groups: createGroupIndex(ctx.directoryPath),
    createClient: (_, timeouts) => createFirecrackerClient(fetch, paths.apiSocket, timeouts),
  }).resume(record, paths);

  expect(api.calls.map((call) => `${call.method} ${call.path}`)).toStrictEqual([
    'GET /',
    'PUT /actions',
  ]);
});

test('#releaseVm stops the page handler of a VM whose mounts fail to release, and names the survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);
  const stub = buildStubJails();

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const handlerPid = await startUffdHandler({
    spawn: Bun.spawn,
    clock: systemClock,
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  const released = createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
  }).releaseVm(paths);

  await expect(released).rejects.toThrowWithMessage(
    VmSurvivedError,
    'jail vm: uid 900000 still runs processes',
  );

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('it reports a surviving page handler when the mount release failed first', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('reed');
  const procRoot = join(ctx.directoryPath, 'proc');
  const handler = join(procRoot, String(ABSENT_PID));

  mkdirSync(handler, { recursive: true });
  writeFileSync(join(handler, 'stat'), `${String(ABSENT_PID)} (handler) S 1 12 12 0 -1`);
  writeFileSync(join(handler, 'cmdline'), `uffd-handler\0--socket\0${paths.uffdSocket}\0`);

  const stub = buildStubJails();

  stub.refuseRelease(new Error('failed mount release'));

  const runner = createVmRunner(stub.jails, {
    run: runCommand,
    spawn: Bun.spawn,
    readFile: readFileSync,
    fetch,
    procRoot,
  });

  await expect(runner.stopVm(ABSENT_PID, paths, false)).rejects.toThrow(VmSurvivedError);
});
