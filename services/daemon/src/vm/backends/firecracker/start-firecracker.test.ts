import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awaitWithClock } from '@impz/shared/test-utils/await-with-clock';
import { systemClock } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { stopPid } from '../../../platform/process/read-stat-fields';
import { ABSENT_PID } from '../../../test-utils/vm/absent-pid';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { startStubFirecrackerProcess } from '../../../test-utils/vm/start-stub-firecracker-process';
import { createGroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import { buildJailerCommand } from './create-jails';
import { readGroupRecord } from './group-record';
import type { GroupRecord } from './group-record';
import { readProcessCgroup } from './read-process-uid';
import {
  buildFirecrackerCommand,
  buildSpawnArgv,
  isImpVm,
  listFirecrackers,
  probeJailedFirecracker,
  probeProcessAlive,
  readLogTail,
  readPidFile,
  readVmOwner,
  startFirecracker,
  waitForExit,
} from './start-firecracker';
import type { FirecrackerLaunch } from './start-firecracker';
import type { SpawnVm } from './types';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-fc-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return { directoryPath: directory };
}

test('#listFirecrackers finds a live firecracker with the socket it serves and its owner', async () => {
  const ctx = setupTest();
  const apiSocket = join(ctx.directoryPath, 'api.sock');

  const child = await startStubFirecrackerProcess(apiSocket);

  const found = listFirecrackers();

  expect(found).toContainEqual({
    pid: child.pid,
    apiSocket,
    owner: { uid: process.getuid?.() ?? 0, cgroup: readProcessCgroup(child.pid) },
  });
});

test('#probeProcessAlive finds a live firecracker serving its socket in the host /proc by default', async () => {
  const ctx = setupTest();

  const child = await startStubFirecrackerProcess(join(ctx.directoryPath, 'api.sock'));

  expect(probeProcessAlive(child.pid, join(ctx.directoryPath, 'api.sock'))).toBeTrue();
});

test('#probeProcessAlive finds a running firecracker serving its socket', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'proc', '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--api-sock\0/run/api.sock\0',
  );

  expect(probeProcessAlive(42, '/run/api.sock', join(ctx.directoryPath, 'proc'))).toBeTrue();
});

test.each([
  { description: 'a zero-byte command line', cmdline: '', mayHoldDisk: true },
  { description: 'one empty argument', cmdline: '\0', mayHoldDisk: false },
  {
    description: 'an empty first argument and a matching API socket flag',
    cmdline: '\0--api-sock\0/run/api.sock\0',
    mayHoldDisk: true,
  },
])('#probeProcessAlive checks a legacy PID with $description', (row) => {
  const ctx = setupTest();
  const procRoot = join(ctx.directoryPath, 'proc');
  const entry = join(procRoot, '42');

  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, 'stat'), '42 (firecracker) S 1 42 42 0 -1');
  writeFileSync(join(entry, 'cmdline'), row.cmdline);

  expect(probeProcessAlive(42, '/run/api.sock', procRoot, 'legacy')).toBe(row.mayHoldDisk);
});

test('#probeProcessAlive finds no firecracker serving another socket under the pid', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'proc', '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--api-sock\0/run/other.sock\0',
  );

  expect(probeProcessAlive(42, '/run/api.sock', join(ctx.directoryPath, 'proc'))).toBeFalse();
});

test.each([
  ['a zombie', 'Z'],
  ['dead', 'X'],
])('#probeProcessAlive finds no firecracker that is %s', (_label, state) => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'stat'),
    `42 (firecracker) ${state} 1 42 42 0 -1`,
  );

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--api-sock\0/run/api.sock\0',
  );

  expect(probeProcessAlive(42, '/run/api.sock', join(ctx.directoryPath, 'proc'))).toBeFalse();
});

test('#probeProcessAlive reads the state past a command name with spaces and parentheses', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'proc', '42', 'stat'), '42 (fc (Z) x) S 1 42 42 0 -1');

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--api-sock\0/run/api.sock\0',
  );

  expect(probeProcessAlive(42, '/run/api.sock', join(ctx.directoryPath, 'proc'))).toBeTrue();
});

test('#probeProcessAlive finds no firecracker once its pid is gone', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc'));

  expect(probeProcessAlive(42, '/run/api.sock', join(ctx.directoryPath, 'proc'))).toBeFalse();
});

test('#waitForExit resolves true once the firecracker is gone', async () => {
  const ctx = setupTest();

  const child = await startStubFirecrackerProcess(join(ctx.directoryPath, 'api.sock'));

  child.kill('SIGKILL');

  const exited = await waitForExit(child.pid, join(ctx.directoryPath, 'api.sock'), 4000);

  expect(exited).toBeTrue();
});

test('#waitForExit resolves false at the timeout while the firecracker still runs', async () => {
  const ctx = setupTest();

  const child = await startStubFirecrackerProcess(join(ctx.directoryPath, 'api.sock'));
  const exited = await waitForExit(child.pid, join(ctx.directoryPath, 'api.sock'), 20);

  expect(exited).toBeFalse();
});

test('#readPidFile reads a missing pid file as none', () => {
  const ctx = setupTest();

  expect(readPidFile(join(ctx.directoryPath, 'pid'))).toBeNull();
});

test.each([
  ['4242\n', 4242],
  ['half', null],
  ['0', null],
  ['-3', null],
])('#readPidFile reads a pid file of %j as %p', (content, expected) => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directoryPath, 'pid'), content);

  expect(readPidFile(join(ctx.directoryPath, 'pid'))).toBe(expected);
});

test('#readLogTail reads the last lines of the log', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directoryPath, 'log'), 'one\ntwo\nthree\n');

  expect(readLogTail(join(ctx.directoryPath, 'log'), 2)).toBe('two\nthree');
});

test('#readLogTail reads at most the last 16 KiB of an endless line', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.directoryPath, 'log'), 'x'.repeat(20 * 1024));

  expect(readLogTail(join(ctx.directoryPath, 'log'))).toBe('x'.repeat(16 * 1024));
});

test('#readLogTail reads a missing log as none', () => {
  const ctx = setupTest();

  expect(readLogTail(join(ctx.directoryPath, 'log'))).toBe('(no log)');
});

test('#buildSpawnArgv detaches the command', () => {
  expect(buildSpawnArgv(['firecracker', '--api-sock', 'api.sock'], null, null)).toStrictEqual([
    'setsid',
    'firecracker',
    '--api-sock',
    'api.sock',
  ]);
});

test('#buildSpawnArgv puts the merge wrapper before a plain firecracker', () => {
  expect(
    buildSpawnArgv(
      buildFirecrackerCommand('/usr/local/bin/firecracker', 'api.sock'),
      null,
      'ksm-exec',
    ),
  ).toStrictEqual(['setsid', 'ksm-exec', '/usr/local/bin/firecracker', '--api-sock', 'api.sock']);
});

test('#buildSpawnArgv puts the merge wrapper before the jailer, so the chroot needs no copy of it', () => {
  const jailer = buildJailerCommand({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase: '/var/lib/imp/jail',
    impId: 'imp',
    user: { uid: 900_000, gid: 900_000 },
    apiSocket: 'api.sock',
  });

  expect(buildSpawnArgv(jailer, null, 'ksm-exec')).toStrictEqual(['setsid', 'ksm-exec', ...jailer]);
});

// /usr/bin/env stands in for ksm-exec, because it too execs the rest of its argv
test('#buildSpawnArgv has ksm-exec join the namespace of an unjailed VM', () => {
  expect(
    buildSpawnArgv(['firecracker'], null, 'ksm-exec', '/var/run/netns/imp-dev-7'),
  ).toStrictEqual(['setsid', 'ksm-exec', '--netns', '/var/run/netns/imp-dev-7', 'firecracker']);
});

test('#buildSpawnArgv has nsenter join the namespace of an unjailed VM that has no merge wrapper', () => {
  expect(buildSpawnArgv(['firecracker'], null, null, '/var/run/netns/imp-dev-7')).toStrictEqual([
    'setsid',
    'nsenter',
    '--net=/var/run/netns/imp-dev-7',
    '--',
    'firecracker',
  ]);
});

test('#buildSpawnArgv records the pid in the cgroup and execs the wrapper and the command', () => {
  const ctx = setupTest();
  const procs = join(ctx.directoryPath, 'cgroup.procs');

  const result = Bun.spawnSync(
    buildSpawnArgv(['echo', '--api-sock', 'api.sock'], procs, '/usr/bin/env'),
  );

  expect(result.stdout.toString()).toBe('--api-sock api.sock\n');
  expect(readFileSync(procs, 'utf8').trim()).toBe(String(result.pid));
});

test('#buildFirecrackerCommand names the API socket', () => {
  expect(buildFirecrackerCommand('/usr/local/bin/firecracker', '/i1/api.sock')).toStrictEqual([
    '/usr/local/bin/firecracker',
    '--api-sock',
    '/i1/api.sock',
  ]);
});

test('#startFirecracker resolves with the pid and writes it to the pid file once the socket opens', async () => {
  const ctx = setupTest();
  const apiSocket = join(ctx.directoryPath, 'api.sock');
  const listen = `Bun.listen({ unix: ${JSON.stringify(apiSocket)}, socket: { data() {} } }); await Bun.sleep(30_000);`;

  const pid = await startFirecracker(
    [process.execPath, '-e', listen],
    {
      apiSocket,
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile: join(ctx.directoryPath, 'log'),
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn: Bun.spawn, clock: systemClock },
  );

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(readPidFile(join(ctx.directoryPath, 'pid'))).toBe(pid);
});

test('#startFirecracker trims the log that earlier boots filled', async () => {
  const ctx = setupTest();
  const apiSocket = join(ctx.directoryPath, 'api.sock');
  const logFile = join(ctx.directoryPath, 'log');
  const listen = `Bun.listen({ unix: ${JSON.stringify(apiSocket)}, socket: { data() {} } }); await Bun.sleep(30_000);`;

  // sparse, so the size costs no write
  writeFileSync(logFile, '');
  truncateSync(logFile, 5 * 1024 * 1024);

  const pid = await startFirecracker(
    [process.execPath, '-e', listen],
    {
      apiSocket,
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile,
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn: Bun.spawn, clock: systemClock },
  );

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(statSync(logFile).size).toBe(1024 * 1024);
});

test('#startFirecracker waits past a socket file that refuses connections until the socket listens', async () => {
  const ctx = setupTest();
  const apiSocket = join(ctx.directoryPath, 'api.sock');
  const path = JSON.stringify(apiSocket);

  const listenLate = [
    `await Bun.write(${path}, '');`,
    'await Bun.sleep(200);',
    `require('node:fs').rmSync(${path});`,
    `Bun.listen({ unix: ${path}, socket: { data() {} } });`,
    'await Bun.sleep(30_000);',
  ].join(' ');

  const pid = await startFirecracker(
    [process.execPath, '-e', listenLate],
    {
      apiSocket,
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile: join(ctx.directoryPath, 'log'),
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn: Bun.spawn, clock: systemClock },
  );

  onTestFinished(() => {
    stopPid(pid);
  });

  const connection = await Bun.connect({ unix: apiSocket, socket: { data: () => {} } });

  onTestFinished(() => {
    connection.end();
  });

  expect(connection.readyState).toBe(1);
});

test('#startFirecracker rejects with the log tail when the process exits before its socket opens', async () => {
  const ctx = setupTest();

  const failure = await startFirecracker(
    ['sh', '-c', 'echo no kvm >&2; exit 1'],
    {
      apiSocket: join(ctx.directoryPath, 'api.sock'),
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile: join(ctx.directoryPath, 'log'),
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn: Bun.spawn, clock: systemClock },
  ).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(
    new Error('firecracker did not open its API socket (exit 1): no kvm'),
  );
});

test('#startFirecracker gives up on a process with no socket once its clock passes the wait', async () => {
  const ctx = setupTest();
  const reads = { count: 0 };

  // each read of the clock is 2 s later than the one before
  const clock = {
    now: () => {
      reads.count += 1;

      return reads.count * 2000;
    },
  };

  const failure = await startFirecracker(
    ['sleep', '30'],
    {
      apiSocket: join(ctx.directoryPath, 'api.sock'),
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile: join(ctx.directoryPath, 'log'),
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn: Bun.spawn, clock },
  ).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);

  expect(failure).toHaveProperty(
    'message',
    expect.stringMatching(/^firecracker did not open its API socket \(exit null\)/u),
  );
});

test('#readVmOwner reads the uid and the cgroup of a process', async () => {
  const ctx = setupTest();

  const child = await startStubFirecrackerProcess(join(ctx.directoryPath, 'api.sock'));

  expect(readVmOwner(child.pid)).toStrictEqual({
    uid: process.getuid?.() ?? 0,
    cgroup: readProcessCgroup(child.pid),
  });
});

test('#isImpVm takes a VM that runs as impd, unjailed', () => {
  expect(isImpVm({ uid: process.getuid?.() ?? 0, cgroup: '/other' }, 'i1', null)).toBeTrue();
});

test('#isImpVm takes a VM that runs as the imp jail uid', () => {
  expect(isImpVm({ uid: 900_001, cgroup: '/other' }, 'i1', 900_001)).toBeTrue();
});

test('#isImpVm takes a VM in the imp cgroup', () => {
  expect(isImpVm({ uid: 900_002, cgroup: '/imps/i1' }, 'i1', null)).toBeTrue();
});

test('#isImpVm refuses a VM of another uid in another cgroup', () => {
  expect(isImpVm({ uid: 900_002, cgroup: '/imps/i2' }, 'i1', 900_001)).toBeFalse();
});

test('#probeJailedFirecracker finds a process run with --id', async () => {
  // bash's own read waits on the open stdin pipe, so bash keeps this argv and
  // runs no child that its SIGKILL would orphan
  const child = Bun.spawn(['bash', '-c', 'read -t 30 || true', 'x', '--id', 'i1'], {
    stdin: 'pipe',
  });

  onTestFinished(() => {
    child.kill('SIGKILL');
  });

  await waitFor(() => {
    expect(readFileSync(`/proc/${String(child.pid)}/cmdline`, 'utf8').split('\0')).toContain(
      '--id',
    );
  });

  expect(probeJailedFirecracker(child.pid)).toBeTrue();
});

test('#probeJailedFirecracker finds an unjailed firecracker not jailed', async () => {
  const ctx = setupTest();

  const child = await startStubFirecrackerProcess(join(ctx.directoryPath, 'api.sock'));

  expect(probeJailedFirecracker(child.pid)).toBeFalse();
});

test('#probeJailedFirecracker reads the command line from the /proc it is given', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--id\0i1\0--api-sock\0/run/api.sock\0',
  );

  expect(probeJailedFirecracker(42, join(ctx.directoryPath, 'proc'))).toBeTrue();
});

test('#listFirecrackers finds each firecracker in the /proc it is given, with its owner', () => {
  const ctx = setupTest();
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(join(procRoot, '42'), { recursive: true });
  mkdirSync(join(procRoot, '43'));
  mkdirSync(join(procRoot, 'self'));
  writeFileSync(join(procRoot, '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');

  writeFileSync(
    join(procRoot, '42', 'cmdline'),
    '/usr/bin/firecracker\0--id\0i1\0--api-sock\0/run/api.sock\0',
  );

  writeFileSync(join(procRoot, '42', 'status'), 'Name:\tfirecracker\nUid:\t900001\t900001\t0\t0\n');
  writeFileSync(join(procRoot, '42', 'cgroup'), '0::/imps/i1\n');
  writeFileSync(join(procRoot, '43', 'stat'), '43 (sleep) S 1 43 43 0 -1');
  writeFileSync(join(procRoot, '43', 'cmdline'), 'sleep\0--api-sock\0/run/api.sock\0');

  expect(listFirecrackers(procRoot)).toStrictEqual([
    { pid: 42, apiSocket: '/run/api.sock', owner: { uid: 900_001, cgroup: '/imps/i1' } },
  ]);
});

test('#waitForExit gives up at the timeout of the injected clock while the firecracker stays', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();

  mkdirSync(join(ctx.directoryPath, 'proc', '42'), { recursive: true });
  writeFileSync(join(ctx.directoryPath, 'proc', '42', 'stat'), '42 (firecracker) S 1 42 42 0 -1');

  writeFileSync(
    join(ctx.directoryPath, 'proc', '42', 'cmdline'),
    'firecracker\0--api-sock\0/run/api.sock\0',
  );

  const exited = await awaitWithClock(
    clock,
    waitForExit(42, '/run/api.sock', 30, {
      clock,
      procRoot: join(ctx.directoryPath, 'proc'),
    }),
  );

  expect(exited).toBeFalse();
  expect(clock.delays).toStrictEqual([10, 10, 10, 10]);
});

test('#waitForExit resolves true at once for a pid gone from the /proc it is given', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();

  mkdirSync(join(ctx.directoryPath, 'proc'));

  const exited = await waitForExit(42, '/run/api.sock', 30, {
    clock,
    procRoot: join(ctx.directoryPath, 'proc'),
  });

  expect(exited).toBeTrue();
  expect(clock.delays).toStrictEqual([]);
});

test('#waitForExit cannot prove a recorded process exited when its stat is unreadable', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(join(procRoot, '42', 'stat'), { recursive: true });

  const watch = { clock, procRoot, startTicks: 55 };

  const exited = await awaitWithClock(clock, waitForExit(42, '/run/api.sock', 30, watch));

  expect(exited).toBeFalse();
});

test('#waitForExit accepts a reused PID as exit even if the replacement names the same socket', async () => {
  const ctx = setupTest();
  const clock = createFakeClock();
  const procRoot = join(ctx.directoryPath, 'proc');

  mkdirSync(join(procRoot, '42'), { recursive: true });
  writeFileSync(join(procRoot, '42', 'stat'), `42 (firecracker) S ${'0 '.repeat(18)}56`);
  writeFileSync(join(procRoot, '42', 'cmdline'), 'firecracker\0--api-sock\0/run/api.sock\0');

  const watch = { clock, procRoot, startTicks: 55 };

  const exited = await awaitWithClock(clock, waitForExit(42, '/run/api.sock', 30, watch));

  expect(exited).toBeTrue();
});

test('#startFirecracker writes the group record before it spawns the process, and fills in its pid after', async () => {
  const ctx = setupTest();
  const paths = buildTestVmPaths(ctx.directoryPath, 'imp1');
  const recordsAtSpawn: (GroupRecord | null)[] = [];

  mkdirSync(paths.runDir, { recursive: true });

  const group = createGroupLaunch(createGroupIndex(null), paths, {
    vmId: 'v_launch',
    jailUid: 900_002,
    isJailed: true,
  });

  const script = [
    `Bun.listen({ unix: ${JSON.stringify(paths.apiSocket)}, socket: { data() {} } });`,
    'await Bun.sleep(30_000);',
  ].join(' ');

  const spawn: FirecrackerLaunch['spawn'] = (argv, options) => {
    recordsAtSpawn.push(readGroupRecord(paths));

    return Bun.spawn(argv, options);
  };

  const pid = await startFirecracker([process.execPath, '-e', script], paths, null, {
    clock: systemClock,
    group,
    spawn,
  });

  onTestFinished(() => {
    stopPid(pid);
  });

  expect(recordsAtSpawn).toStrictEqual([
    {
      impId: 'imp1',
      vmId: 'v_launch',
      jailUid: 900_002,
      vmm: null,
      jailer: { id: 'imp1' },
      pageHandler: null,
      apiSocket: paths.apiSocket,
    },
  ]);

  expect(readGroupRecord(paths)?.vmm).toStrictEqual({ pid, startTicks: expect.toBePositive() });
});

test('#startFirecracker stops the process it spawned when the group record cannot take its pid', async () => {
  const ctx = setupTest();
  const paths = buildTestVmPaths(ctx.directoryPath, 'imp1');
  const spawned: number[] = [];

  mkdirSync(paths.runDir, { recursive: true });

  const group = createGroupLaunch(createGroupIndex(null), paths, {
    vmId: 'v_launch',
    jailUid: null,
    isJailed: false,
  });

  // a directory with a file in it where the record sits fails the rename that fills in the pid
  const spawn: FirecrackerLaunch['spawn'] = (argv, options) => {
    const child = Bun.spawn(argv, options);

    spawned.push(child.pid);

    rmSync(paths.groupFile);
    mkdirSync(paths.groupFile);
    writeFileSync(join(paths.groupFile, 'keep'), '');

    return child;
  };

  const script = 'await Bun.sleep(30_000);';

  await expect(
    startFirecracker([process.execPath, '-e', script, paths.apiSocket], paths, null, {
      clock: systemClock,
      group,
      spawn,
    }),
  ).rejects.toBeInstanceOf(Error);

  const [pid = 0] = spawned;

  onTestFinished(() => {
    stopPid(pid);
  });

  await waitFor(() => {
    expect(probeProcessAlive(pid, paths.apiSocket)).toBeFalse();
  });
});

test('#startFirecracker leaves the VM command unrun if the parent closes its pipe before publishing a PID', async () => {
  const ctx = setupTest();
  const paths = buildTestVmPaths(ctx.directoryPath, 'imp1');
  const marker = join(ctx.directoryPath, 'started');
  const children: Promise<number>[] = [];

  mkdirSync(paths.runDir, { recursive: true });

  const group = createGroupLaunch(createGroupIndex(null), paths, {
    vmId: 'v_launch',
    jailUid: null,
    isJailed: false,
  });

  await expect(
    startFirecracker(['touch', marker], paths, null, {
      clock: systemClock,
      group,
      spawn: (argv, options) => {
        const child = Bun.spawn(argv, { ...options, stdin: 'pipe' });

        children.push(Promise.resolve(child.stdin.end()).then(() => child.exited));
        throw new Error('parent lost before PID publication');
      },
    }),
  ).rejects.toThrow('parent lost before PID publication');

  await Promise.all(children);

  expect([existsSync(marker), readGroupRecord(paths)?.vmm]).toStrictEqual([false, null]);
});

test('#startFirecracker starts the command through the spawn it is given', async () => {
  const ctx = setupTest();
  const calls: string[][] = [];

  // a firecracker that has already exited, under a pid no process holds
  const spawn: SpawnVm = (argv) => {
    calls.push(argv);

    return { pid: ABSENT_PID, exitCode: 1, unref: () => {} };
  };

  const failure = await startFirecracker(
    ['/opt/firecracker', '--api-sock', '/i1/api.sock'],
    {
      apiSocket: join(ctx.directoryPath, 'api.sock'),
      vsockSocket: join(ctx.directoryPath, 'vsock.sock'),
      logFile: join(ctx.directoryPath, 'log'),
      pidFile: join(ctx.directoryPath, 'pid'),
    },
    null,
    { spawn, clock: systemClock },
  ).catch((error_: unknown) => error_);

  expect({ failure, calls }).toStrictEqual({
    failure: new Error('firecracker did not open its API socket (exit 1): '),
    calls: [['setsid', '/opt/firecracker', '--api-sock', '/i1/api.sock']],
  });
});

test('it skips a proc entry that vanishes before its command line can be read', () => {
  const ctx = setupTest();
  const root = join(ctx.directoryPath, 'proc');

  mkdirSync(join(root, '42'), { recursive: true });

  expect(listFirecrackers(root, true)).toStrictEqual([]);
});

test('it refuses to certify a scan when reading a command line fails', () => {
  const ctx = setupTest();
  const root = join(ctx.directoryPath, 'proc');

  mkdirSync(join(root, '42', 'cmdline'), { recursive: true });

  expect(() => listFirecrackers(root, true)).toThrow(/EISDIR/u);
});

test('it refuses to certify a Firecracker process without a socket argument', () => {
  const ctx = setupTest();
  const root = join(ctx.directoryPath, 'proc');

  mkdirSync(join(root, '42'), { recursive: true });
  writeFileSync(join(root, '42', 'cmdline'), 'firecracker');

  expect(() => listFirecrackers(root, true)).toThrow('Cannot identify a Firecracker process');
});
