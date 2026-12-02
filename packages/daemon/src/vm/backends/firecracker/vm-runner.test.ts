import { expect, mock, onTestFinished, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as setImmediatePromise } from 'node:timers/promises';
import { create } from '@bufbuild/protobuf';
import { FRAME_TYPES, PingSchema, encodeMessageFrame } from '@impz/agent-protocol';
import { buildAdvancingClock } from '@impz/shared/test-utils/build-advancing-clock';
import { createStubUffdHandler } from '@impz/testing/stand-in/vm/create-stub-uffd-handler';
import { startStubAgent } from '@impz/testing/stand-in/vm/start-stub-agent';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { deriveSlotAddress, parseSubnet } from '../../../host-net/net/derive-slot-address';
import { readStartTicks, stopPid } from '../../../platform/process/read-stat-fields';
import { buildMockTemplateBuildPlan } from '../../../test-utils/vm/build-mock-template-build-plan';
import { buildMockTemplateRestorePlan } from '../../../test-utils/vm/build-mock-template-restore-plan';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { createStubKsmExec } from '../../../test-utils/vm/create-stub-ksm-exec';
import { makeRecordingFirecrackerClient } from '../../../test-utils/vm/make-recording-firecracker-client';
import {
  buildStubFirecrackerArgv,
  startStubFirecracker,
} from '../../../test-utils/vm/start-stub-firecracker';
import { startStubFirecrackerApi } from '../../../test-utils/vm/start-stub-firecracker-api';
import { startStubParkedAgent } from '../../../test-utils/vm/start-stub-parked-agent';
import { writeStubUffdStats } from '../../../test-utils/vm/write-stub-uffd-stats';
import { sendPing } from '../../agent-client/send-agent-request';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import { buildSnapshotPaths } from '../../storage/build-imp-paths';
import { createGroupIndex } from './create-group-index';
import { buildJailerCommand } from './create-jails';
import { createFirecrackerClient } from './firecracker-client';
import { readGroupRecord, writeGroupRecord } from './group-record';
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

test('#sleepVm resumes a VM whose pause fails and leaves it running, its limit back', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm {"state":"Paused"}'],
    isLoggingBodies: true,
  });

  const limits: string[] = [];

  const cgroup = {
    procsPath: '/nonexistent',
    liftLimit: () => {
      limits.push('lifted');
    },
    applyLimit: () => {
      limits.push('applied');
    },
  };

  const sleeping = createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    cgroup,
    paths,
  );

  expect(sleeping).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    'PATCH /vm {"state":"Resumed"}',
  ]);

  expect(limits).toStrictEqual(['lifted', 'applied']);
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVm kills a VM whose pause and resume both fail', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    failures: ['PATCH /vm'],
  });

  expect(
    createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
      vm.pid,
      paths,
      null,
      paths,
    ),
  ).rejects.toThrow('refused PATCH /vm');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
});

test('#sleepVm writes only the pages a woken VM dirtied, over a copy of the memory file it woke from', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aBc', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}.new","mem_file_path":"${paths.memFile}.new","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVm writes a woken VM into another slot over a copy of the memory file it woke from', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const slot = buildSnapshotPaths(join(paths.directory, 'watchdog'));

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    slot,
  );

  expect(readFileSync(slot.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${slot.vmstate}.new","mem_file_path":"${slot.memFile}.new","sync_snapshot_files":true}`,
  ]);
});

test('#sleepVm takes a full snapshot of a VM that does not track its dirty pages, though a memory file is there to copy', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}`);

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: false },
  });

  const timings = await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}.new","mem_file_path":"${paths.memFile}.new","sync_snapshot_files":true}`,
  ]);

  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVm takes a full snapshot of a VM that does not track its dirty pages', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [], isTrackingDirtyPages: false },
  });

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Full","snapshot_path":"${paths.vmstate}.new","mem_file_path":"${paths.memFile}.new","sync_snapshot_files":true}`,
  ]);
});

test('#sleepVm takes a full snapshot of a woken VM whose memory file cannot be copied', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    memory: { pages: 'aB', dirtyPages: [1], isTrackingDirtyPages: true },
  });

  const timings = await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'a'.repeat(4096)}${'B'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(timings).toContainKey('copyBaseFailed');
});

test('#sleepVm removes the memory file a woken VM woke from when its snapshot fails, and leaves the VM running', async () => {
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

  const sleeping = createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');
  expect(existsSync(paths.memFile)).toBeFalse();
  expect(existsSync(`${paths.memFile}.new`)).toBeFalse();
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
});

test('#sleepVm removes the memory file a VM woke from when a full snapshot fails after its machine config did not answer', async () => {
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

  const sleeping = createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(sleeping).rejects.toThrow('refused PUT /snapshot/create');
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Full"');
  expect(existsSync(paths.memFile)).toBeFalse();
});

test('#readGuestUptimeMs asks the agent with a 250 ms deadline', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const ping = mock(() =>
    Promise.resolve(create(PingSchema, { ok: true, version: '0.1.0', uptimeMs: 1350 })),
  );

  const uptime = await createVmRunner(buildStubJails().jails, {
    readFile: readFileSync,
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
    readFile: readFileSync,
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
    readFile: readFileSync,
  }).readGuestUptimeMs(paths);

  expect(uptime).toBeNull();
});

test('#startVm returns the steps the guest reports for its boot', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
  }).startVm({
    arch: 'x86_64',
    firecrackerBin: 'firecracker',
    kernelPath: '/data/system/vmlinux',
    systemDrivePath: '/data/system/drives/system.squashfs',
    paths,
    address: deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 }),
    impId: 'vm',
    hostname: 'dev',
    vcpus: 1,
    memoryMib: 256,
    maxMemoryMib: 256,
    dns: ['1.1.1.1'],
    cgroup: null,
    isIdentityReset: false,
    jail: { uid: 900_000, gid: 900_000 },
  });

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
});

test('#startVm fails a boot whose Firecracker API refuses every call, and leaves no rejection unhandled', async () => {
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

  const runner = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    createClient: (_, timeouts) => createFirecrackerClient(apiSocket, timeouts),
  });

  const starting = runner.startVm({
    arch: 'x86_64',
    firecrackerBin: 'firecracker',
    kernelPath: '/data/system/vmlinux',
    systemDrivePath: '/data/system/drives/system.squashfs',
    paths,
    address: deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 }),
    impId: 'vm',
    hostname: 'dev',
    vcpus: 1,
    memoryMib: 256,
    maxMemoryMib: 256,
    dns: ['1.1.1.1'],
    cgroup: null,
    isIdentityReset: false,
    jail: { uid: 900_000, gid: 900_000 },
  });

  const failure = await starting.then(
    () => null,
    (error: unknown) => error,
  );

  await api.cut();

  // Bun reports an unhandled rejection once the microtask queue drains,
  // so one macrotask turn after the reject is enough to see it
  await setImmediatePromise();

  expect(failure).toBeInstanceOf(Error);
  expect(unhandled).toStrictEqual([]);
});

test('#readVmState reads the VM state from the API', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const state = await createVmRunner(buildStubJails().jails, {
    readFile: readFileSync,
  }).readVmState(paths);

  expect(state).toBe('Running');
});

test('#readVmState asks Firecracker through the client the runner is given', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const sockets: string[] = [];

  await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const runner = createVmRunner(buildStubJails().jails, {
    readFile: readFileSync,
    createClient: (socketPath, timeouts) => {
      sockets.push(socketPath);

      return createFirecrackerClient(socketPath, timeouts);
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
    readFile: readFileSync,
    createClient: makeRecordingFirecrackerClient(calls),
  });

  const building = runner.createTemplateVm(plan);

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startStubParkedAgent(plan.paths.vsockSocket);
  await building;

  expect(calls).toIncludeAllMembers([
    `${plan.paths.apiSocket} putMachineConfig`,
    `${plan.paths.apiSocket} instanceStart`,
    `${plan.paths.apiSocket} createSnapshot`,
  ]);
});

test('#loadTemplateVm restores a template through the client the runner is given', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('i1');
  const calls: string[] = [];

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath }),
  });

  const runner = createVmRunner(stub.jails, {
    readFile: readFileSync,
    createClient: makeRecordingFirecrackerClient(calls),
  });

  const restoring = runner.loadTemplateVm(
    buildMockTemplateRestorePlan({ paths, jail: { uid: 900_001, gid: 900_001 } }),
  );

  await waitFor(() => {
    expect(existsSync(paths.apiSocket)).toBeTrue();
  });

  const pid = Number(readFileSync(paths.pidFile, 'utf8'));

  onTestFinished(() => {
    stopPid(pid);
  });

  await startStubParkedAgent(paths.vsockSocket);
  await restoring;

  expect(calls).toStrictEqual([
    `${paths.apiSocket} loadSnapshot`,
    `${paths.apiSocket} resume`,
    `${paths.apiSocket} patchDrive`,
    `${paths.apiSocket} readVersion`,
  ]);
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
    createVmRunner(buildStubJails().jails, { readFile: readFileSync, procRoot }).listVms(),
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
    readFile: readFileSync,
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

  await createVmRunner(stub.jails, { readFile: readFileSync }).resumeVm(vm.pid, paths);

  expect(stub.notes).toStrictEqual(['remove uffd device vm', 'seal']);
  expect(readFileSync(ctx.logPath, 'utf8')).toBe('PATCH /vm {"state":"Resumed"}\n');
});

test('#finishWake waits 15 s for the agent, so a guest that reads its memory file cold can answer', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const clock = createFakeClock();

  const finishing = createVmRunner(buildStubJails().jails, {
    readFile: readFileSync,
    clock: buildAdvancingClock(clock),
  }).finishWake(paths);

  expect(finishing).rejects.toThrow(/^agent did not answer within 15000 ms \(last error: /u);
});

test('#resumeVm kills a VM whose seal finds anything planted in run/, and never resumes it', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const stub = buildStubJails();

  stub.refuseSeal(
    new Error('jail vm: the VM left planted in run/; a VM that writes there is compromised'),
  );

  expect(
    createVmRunner(stub.jails, { readFile: readFileSync }).resumeVm(vm.pid, paths),
  ).rejects.toThrow('a VM that writes there is compromised');

  expect(existsSync(ctx.logPath)).toBeFalse();
  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
  expect(stub.notes).toStrictEqual(['remove uffd device vm', 'seal', 'release vm']);
});

test('#stopVm releases the jail on a hard stop, as a checkpoint restore asks', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const stub = buildStubJails();

  await createVmRunner(stub.jails, { readFile: readFileSync }).stopVm(vm.pid, paths, false);

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeFalse();
  expect(stub.notes).toStrictEqual(['release vm']);
});

test('#startVm returns a handle that names the VM in its group record', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const starting = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    groups: createGroupIndex(ctx.directoryPath),
  }).startVm({
    arch: 'x86_64',
    firecrackerBin: 'firecracker',
    kernelPath: '/data/system/vmlinux',
    systemDrivePath: '/data/system/drives/system.squashfs',
    paths,
    address: deriveSlotAddress(3, { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 }),
    impId: 'vm',
    hostname: 'dev',
    vcpus: 1,
    memoryMib: 256,
    maxMemoryMib: 256,
    dns: ['1.1.1.1'],
    cgroup: null,
    isIdentityReset: false,
    jail: { uid: 900_000, gid: 900_000 },
  });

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
  });
});

test('#stopVm leaves the page handler running when it stops a stray', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const stray = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const handlerPid = await startUffdHandler({
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).stopVm(
    stray.pid,
    paths,
    false,
    true,
  );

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

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).stopVm(
    vm.pid,
    paths,
    false,
  );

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
    vmm: { pid: vm.pid, startTicks: 1 },
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  });

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync, groups }).stopVm(
    vm.pid,
    paths,
    false,
  );

  expect(readGroupRecord(paths)?.vmId).toBe('v_stopped');
});

test('#stopVm keeps the record and the jail of a running VM when the process it stops is another one', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails();

  const stray = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const running = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  onTestFinished(() => {
    stopPid(running.pid);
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

  await createVmRunner(stub.jails, { readFile: readFileSync }).stopVm(stray.pid, paths, false);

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

  await createVmRunner(stub.jails, { readFile: readFileSync, procRoot }).stopVm(99, paths, false);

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
    readFile: readFileSync,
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
    readFile: readFileSync,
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
    readFile: readFileSync,
    procRoot: join(ctx.directoryPath, 'proc'),
  }).stopVm(42, paths, true);

  expect(stub.notes).toStrictEqual(['release vm']);
});

test('#wakeVm releases the mounts of a jail prepare that fails partway, and restores the limit', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const calls: string[] = [];

  const stub = buildStubJails({
    onNote: (note) => {
      calls.push(note);
    },
  });

  stub.refusePrepare(new Error('mount --rbind: no space'));

  expect(
    createVmRunner(stub.jails, { readFile: readFileSync }).wakeVm({
      firecrackerBin: 'firecracker',
      paths,
      cgroup: {
        procsPath: '/nonexistent',
        liftLimit: () => {
          calls.push('lifted');
        },
        applyLimit: () => {
          calls.push('applied');
        },
      },
      jail: { uid: 900_000, gid: 900_000 },
      readOnlyFiles: [],
    }),
  ).rejects.toThrowWithMessage(Error, 'mount --rbind: no space');

  expect(calls).toStrictEqual([
    'lifted',
    'prepare vm late=false disk=true',
    'release vm',
    'applied',
  ]);
});

test('#wakeVm starts a jailed VM through the merge wrapper, which runs the jailer outside the chroot', () => {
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

  expect(
    createVmRunner(buildStubJails({ argv: command }).jails, {
      readFile: readFileSync,
      mergeWrapper: wrapper.path,
    }).wakeVm({
      firecrackerBin: 'firecracker',
      paths,
      cgroup: null,
      jail: { uid: 900_000, gid: 900_000 },
      readOnlyFiles: [],
    }),
  ).rejects.toThrow('did not open its API socket');

  expect(wrapper.readArgv()).toStrictEqual([...command]);
});

test('#wakeVm loads the snapshot with dirty page tracking, so the next sleep takes a diff', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = createVmRunner(buildStubJails({ argv }).jails, { readFile: readFileSync }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
  });

  expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('#wakeVm waits 15 s for the agent of a resumed guest before it fails the wake', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });
  const clock = createFakeClock();

  const waking = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    clock: buildAdvancingClock(clock),
  }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
  });

  expect(waking).rejects.toThrow(
    /^wake failed: agent did not answer within 15000 ms \(last error: /u,
  );
});

test('#wakeVm removes the userfaultfd node of the jail after the load and before the seal', () => {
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

  const waking = createVmRunner(stub.jails, {
    readFile: readFileSync,
    uffdHandlerBin: handler.path,
  }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: '2M',
  });

  expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n').slice(1)).toStrictEqual([
    'PUT /snapshot/load',
    'remove uffd device vm',
    'seal',
    'PATCH /vm',
    'release vm',
  ]);
});

test('#wakeVm loads a 2M snapshot through its page handler on 2 MiB pages, with no dirty page tracking', () => {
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

  const waking = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    uffdHandlerBin: handler.path,
  }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: '2M',
  });

  expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"Uffd","backend_path":"${paths.uffdSocket}"},"resume_vm":false,"huge_pages":"2M"}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);

  expect(handler.readStarts()).toStrictEqual([
    {
      options: { socket: paths.uffdSocket, uid: '900000', gid: '900000' },
      served: 'guest pages',
    },
  ]);
});

test('#releaseVm stops the page handler of a VM whose process is already gone', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, '');

  const handlerPid = await startUffdHandler({
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).releaseVm(paths);

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('#wakeVm stops the page handler of a 2M wake that fails', async () => {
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

  const waking = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    uffdHandlerBin: handler.path,
  }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: '2M',
  });

  expect(waking).rejects.toThrow('refused PATCH /vm');

  await waitFor(() => {
    expect(readHandlerState(paths).state).toBe('gone');
  });
});

test('#wakeVm names its group in the error when the jail cleanup of a failed wake finds a survivor', async () => {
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

  const error = await createVmRunner(stub.jails, { readFile: readFileSync })
    .wakeVm({
      firecrackerBin: 'firecracker',
      paths,
      cgroup: null,
      jail: { uid: 900_000, gid: 900_000 },
      readOnlyFiles: [],
    })
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVm names its group in the error when Firecracker exits early and the jail cleanup finds a survivor', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const stub = buildStubJails({ argv: ['/bin/false'] });

  stub.refuseRelease(new VmSurvivedError(777, 'jail vm: uid 900000 still runs processes'));

  const error = await createVmRunner(stub.jails, { readFile: readFileSync })
    .wakeVm({
      firecrackerBin: 'firecracker',
      paths,
      cgroup: null,
      jail: { uid: 900_000, gid: 900_000 },
      readOnlyFiles: [],
    })
    .catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(VmSurvivedError);
  expect(error).toMatchObject({ pid: 777, vmId: readGroupRecord(paths)?.vmId });
  expect(readGroupRecord(paths)?.vmId).toStartWith('v_');
});

test('#wakeVm returns the counts the page handler of a 2M wake made by the time the guest answers', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, 'guest pages');

  const argv = buildStubFirecrackerArgv({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const waking = createVmRunner(buildStubJails({ argv }).jails, {
    readFile: readFileSync,
    uffdHandlerBin: handler.path,
  }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: '2M',
  });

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

  const vm = await waking;

  onTestFinished(() => {
    stopPid(vm.pid);
  });

  expect(vm.pageHandler).toStrictEqual({ faults: 57, blocks: 40, serveMs: 96 });
});

test('#wakeVm refuses a 2M snapshot with no page handler before it loads', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
  });

  const waking = createVmRunner(buildStubJails({ argv }).jails, { readFile: readFileSync }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: '2M',
  });

  expect(waking).rejects.toThrow('IMP_HUGE_PAGES is off');
  expect(existsSync(ctx.logPath)).toBeFalse();
});

test('#wakeVm loads a 2M snapshot on host pages with dirty page tracking when it is asked for none', () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const argv = buildStubFirecrackerArgv({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    isLoggingBodies: true,
    failures: ['PATCH /vm'],
  });

  const waking = createVmRunner(buildStubJails({ argv }).jails, { readFile: readFileSync }).wakeVm({
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: { uid: 900_000, gid: 900_000 },
    readOnlyFiles: [],
    hugePages: 'None',
  });

  expect(waking).rejects.toThrow('refused PATCH /vm');

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    `PUT /snapshot/load {"snapshot_path":"${paths.vmstate}","mem_backend":{"backend_type":"File","backend_path":"${paths.memFile}"},"resume_vm":false,"track_dirty_pages":true,"huge_pages":"None"}`,
    'PATCH /vm {"state":"Resumed"}',
  ]);
});

test('#sleepVm writes the blocks a woken 2M VM holds over a copy of the file its page handler serves', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  mkdirSync(paths.snapshotDir, { recursive: true });
  writeFileSync(paths.memFile, `${'a'.repeat(4096)}${'b'.repeat(4096)}${'c'.repeat(4096)}`);

  const handlerPid = await startUffdHandler({
    handlerBin: handler.path,
    paths,
    memFile: paths.memFile,
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  rmSync(paths.memFile);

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

  const timings = await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(paths.memFile, 'latin1')).toBe(
    `${'a'.repeat(4096)}${'B'.repeat(4096)}${'c'.repeat(4096)}`,
  );

  expect(readFileSync(ctx.logPath, 'utf8').trim().split('\n')).toStrictEqual([
    'GET /machine-config',
    'PATCH /vm {"state":"Paused"}',
    `PUT /snapshot/create {"snapshot_type":"Diff","snapshot_path":"${paths.vmstate}.new","mem_file_path":"${paths.memFile}.new","sync_snapshot_files":true}`,
  ]);

  expect(timings).toContainKey('copyBase');
});

test('#sleepVm writes the blocks a cold-booted 2M VM holds over an empty memory file', async () => {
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

  const timings = await createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
    vm.pid,
    paths,
    null,
    paths,
  );

  expect(readFileSync(paths.memFile, 'latin1')).toBe(`${'A'.repeat(4096)}${'\0'.repeat(4096)}`);
  expect(readFileSync(ctx.logPath, 'utf8')).toInclude('{"snapshot_type":"Diff"');
  expect(timings).not.toContainKey('copyBase');
});

test('#sleepVm refuses a 2M VM whose page handler is gone and leaves it running', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');

  const vm = await startStubFirecracker({
    apiSocket: paths.apiSocket,
    logPath: ctx.logPath,
    memory: { pages: 'AB', dirtyPages: [], isTrackingDirtyPages: false, hugePages: '2M' },
  });

  writeFileSync(paths.uffdPidFile, '999999999\n');

  expect(
    createVmRunner(buildStubJails().jails, { readFile: readFileSync }).sleepVm(
      vm.pid,
      paths,
      null,
      paths,
    ),
  ).rejects.toThrowWithMessage(Error, 'its page handler is gone, so its memory cannot be read');

  expect(probeProcessAlive(vm.pid, paths.apiSocket)).toBeTrue();
  expect(existsSync(paths.memFile)).toBeFalse();
});

test('#watchUffdHandler stops a VM whose page handler dies', async () => {
  const ctx = setupTest();
  const paths = ctx.createImpDir('vm');
  const handler = createStubUffdHandler(ctx.directoryPath);

  writeFileSync(join(ctx.directoryPath, 'mem'), '');

  const vm = await startStubFirecracker({ apiSocket: paths.apiSocket, logPath: ctx.logPath });

  const handlerPid = await startUffdHandler({
    handlerBin: handler.path,
    paths,
    memFile: join(ctx.directoryPath, 'mem'),
    jail: null,
    cgroup: null,
  });

  onTestFinished(() => {
    stopPid(handlerPid);
  });

  createVmRunner(buildStubJails().jails, { readFile: readFileSync }).watchUffdHandler(
    vm.pid,
    paths,
  );

  process.kill(handlerPid, 'SIGKILL');

  expect(vm.exited).resolves.not.toBe(0);
});
