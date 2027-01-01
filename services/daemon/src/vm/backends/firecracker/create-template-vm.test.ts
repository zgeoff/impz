import { expect, onTestFinished, spyOn, test } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestGuest } from '@impz/testing/stand-in/vm/start-test-guest';
import { systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { VmSurvivedError } from '../../../core/drivers/vm/vm-survived-error';
import { buildMockTemplateBuildPlan } from '../../../test-utils/vm/build-mock-template-build-plan';
import { buildStubJails } from '../../../test-utils/vm/build-stub-jails';
import { buildStubFirecrackerArgv } from '../../../test-utils/vm/start-stub-firecracker';
import { GROUP_RUN_FILE } from '../../storage/vm-paths';
import { createTemplateVm } from './create-template-vm';
import { createFirecrackerClient } from './firecracker-client';
import { readGroupRecord } from './group-record';
import { readPidFile } from './start-firecracker';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-tpl-vm-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory, logPath: join(directory, 'calls.log') };
}

test('#buildTemplateVm keeps the group and jail when the API timeout kill leaves a process', async () => {
  const ctx = setupTest();

  const plan = buildMockTemplateBuildPlan({
    workDir: ctx.directoryPath,
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({ argv: ['firecracker'] });
  let pid = 0;
  let nowMs = 0;
  const kill = process.kill.bind(process);

  const signal = spyOn(process, 'kill').mockImplementation((target, sent) =>
    target === pid ? true : kill(target, sent),
  );

  onTestFinished(() => {
    signal.mockRestore();
  });

  const building = createTemplateVm(plan, stub.jails, {
    spawn: (_argv, options) => {
      const child = Bun.spawn(['sh', '-c', 'read line; exec sleep 30'], options);

      pid = child.pid;

      onTestFinished(() => {
        child.kill();
      });

      return child;
    },
    clock: {
      now: () => {
        nowMs += 4000;

        return nowMs;
      },
    },
    createClient: createFirecrackerClient.bind(null, fetch),
  });

  await expect(building).rejects.toBeInstanceOf(VmSurvivedError);

  expect(existsSync(join(plan.paths.runDir, GROUP_RUN_FILE))).toBeTrue();
  expect(stub.notes).not.toContain(`release ${plan.jailId}`);
});

test('#buildTemplateVm keeps the group, jail and snapshot if exit cannot be proved', async () => {
  const ctx = setupTest();
  const procRoot = join(ctx.directoryPath, 'proc');

  const plan = buildMockTemplateBuildPlan({
    workDir: ctx.directoryPath,
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });
  mkdirSync(plan.snapshotDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
  });

  const options = {
    procRoot,
    clock: systemClock,
    spawn: (...args: Parameters<Parameters<typeof createTemplateVm>[2]['spawn']>) => {
      const child = Bun.spawn(...args);

      onTestFinished(() => {
        child.kill();
      });

      return child;
    },
    createClient: () => {
      const pid = readPidFile(plan.paths.pidFile);

      invariant(pid !== null);
      mkdirSync(join(procRoot, String(pid), 'stat'), { recursive: true });
      throw new Error('the VM refused configuration');
    },
  };

  const building = createTemplateVm(plan, stub.jails, options);

  await expect(building).rejects.toBeInstanceOf(VmSurvivedError);

  expect({
    group: existsSync(join(plan.paths.runDir, GROUP_RUN_FILE)),
    snapshot: existsSync(plan.snapshotDir),
    released: stub.notes.includes(`release ${plan.jailId}`),
  }).toStrictEqual({ group: true, snapshot: true, released: false });
});

test('#buildTemplateVm releases the jail of a build before its files go to root, readable by all', async () => {
  const ctx = setupTest();

  // the test's own uid, because a chown to another uid needs root
  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: user,
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
    onNote: (note) => {
      appendFileSync(ctx.logPath, `${note}\n`);
    },
  });

  const memModes: string[] = [];

  const building = createTemplateVm(
    plan,
    {
      ...stub.jails,
      release: (id) => {
        memModes.push((lstatSync(plan.memFile).mode & 0o777).toString(8));

        return stub.jails.release(id);
      },
    },
    {
      spawn: Bun.spawn,
      clock: systemClock,
      createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
    },
  );

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  const calls = readFileSync(ctx.logPath, 'utf8').trim().split('\n');

  expect(calls).toStrictEqual([
    'prepare build tpl-build',
    'PUT /boot-source',
    'PUT /machine-config',
    'PUT /drives/rootfs',
    'PUT /drives/system',
    'PUT /vsock',
    'PUT /network-interfaces/eth0',
    'PUT /balloon',
    'remove uffd device tpl-build',
    'seal',
    'PUT /actions',
    'PATCH /vm',
    'PUT /snapshot/create',
    'release tpl-build',
  ]);

  expect(memModes).toStrictEqual(['600']);
  expect(lstatSync(plan.memFile).mode & 0o777).toBe(0o644);
  expect(lstatSync(plan.vmstate).mode & 0o777).toBe(0o644);
});

test('#buildTemplateVm binds the kernel and the system drive into a jailed build read-only', async () => {
  const ctx = setupTest();
  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: user,
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
  });

  const building = createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
  });

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  expect(stub.plans).toStrictEqual([
    {
      id: 'tpl-build',
      user,
      workDir: plan.workDir,
      paths: plan.paths,
      readOnlyFiles: [plan.kernelPath, plan.systemDrivePath],
      scratchFiles: [{ path: plan.placeholderPath, sizeFrom: plan.placeholderPath }],
      netns: null,
    },
  ]);
});

test('#buildTemplateVm keeps a group record of the build VM while it runs, and removes it after', async () => {
  const ctx = setupTest();

  // the test's own uid, because a chown to another uid needs root
  const user = { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: user,
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
  });

  const building = createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
  });

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  const paths = {
    impId: 'tpl-build',
    apiSocket: plan.paths.apiSocket,
    groupFile: join(plan.paths.runDir, GROUP_RUN_FILE),
  };

  const pid = readPidFile(plan.paths.pidFile);

  invariant(pid !== null);

  const during = readGroupRecord(paths);

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  expect(during).toStrictEqual({
    impId: 'tpl-build',
    vmId: plan.vmId,
    jailUid: user.uid,
    vmm: { pid, startTicks: expect.toBePositive() },
    jailer: { id: 'tpl-build' },
    pageHandler: null,
    apiSocket: plan.paths.apiSocket,
  });

  expect(existsSync(paths.groupFile)).toBeFalse();
});

test('#buildTemplateVm configures the VM through the client factory it is given', async () => {
  const ctx = setupTest();
  const sockets: string[] = [];

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({ apiSocket: plan.paths.apiSocket, logPath: ctx.logPath }),
  });

  const building = createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => {
      sockets.push(socketPath);

      return createFirecrackerClient(fetch, socketPath, timeouts);
    },
  });

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  expect(sockets).toStrictEqual([plan.paths.apiSocket]);
});

test('#buildTemplateVm fails a build whose VM refuses its config', async () => {
  const ctx = setupTest();

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: plan.paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['PUT '],
    }),
  });

  const failure = await createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
  }).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);
  expect(failure).toHaveProperty('message', expect.stringMatching(/^template build failed: /u));
});

test('#buildTemplateVm releases the jail of a build that fails, and leaves no snapshot', async () => {
  const ctx = setupTest();

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: plan.paths.apiSocket,
      logPath: ctx.logPath,
      failures: ['PUT '],
    }),
  });

  const failure = await createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
  }).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);
  expect(stub.notes.at(-1)).toBe('release tpl-build');
  expect(existsSync(plan.snapshotDir)).toBeFalse();
});

test('#buildTemplateVm boots a 2M build on 2 MiB pages and snapshots only the blocks it holds', async () => {
  const ctx = setupTest();

  const plan = buildMockTemplateBuildPlan({
    workDir: join(ctx.directoryPath, '.build-1'),
    jailId: 'tpl-build',
    jail: { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 },
    hugePages: '2M',
  });

  mkdirSync(plan.paths.runDir, { recursive: true });

  const stub = buildStubJails({
    argv: buildStubFirecrackerArgv({
      apiSocket: plan.paths.apiSocket,
      logPath: ctx.logPath,
      isLoggingBodies: true,
    }),
  });

  const building = createTemplateVm(plan, stub.jails, {
    spawn: Bun.spawn,
    clock: systemClock,
    createClient: (socketPath, timeouts) => createFirecrackerClient(fetch, socketPath, timeouts),
  });

  await waitFor(() => {
    expect(existsSync(plan.paths.apiSocket)).toBeTrue();
  });

  await startTestGuest(plan.paths.vsockSocket, { isParked: true });
  await building;

  const calls = readFileSync(ctx.logPath, 'utf8').trim().split('\n');

  expect(calls.find((call) => call.startsWith('PUT /machine-config'))).toInclude(
    '"huge_pages":"2M"',
  );

  expect(calls.find((call) => call.startsWith('PUT /snapshot/create'))).toInclude(
    '"snapshot_type":"Diff"',
  );
});
