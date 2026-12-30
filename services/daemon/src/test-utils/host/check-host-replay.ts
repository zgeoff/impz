import { expect, onTestFinished } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { readStartTicks } from '../../platform/process/read-stat-fields';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { writeGroupRecord } from '../../vm/backends/firecracker/group-record';
import { buildTestVmPaths } from '../vm/build-test-vm-paths';

export async function checkHostReplay(backend: 'stub' | 'linux', moment: 'before' | 'after') {
  const dataDir = mkdtempSync(join(tmpdir(), 'host-replay-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  symlinkSync('pid:[4026531836]', join(dataDir, 'namespace'));
  writeFileSync(join(dataDir, 'taint'), '128');

  writeFileSync(
    join(dataDir, 'kmsg'),
    '4,20,300,-;Oops: 0000 [#1] SMP\n4,21,301,-;CPU: 1 PID: 73 Comm: worker\n',
  );

  const paths = buildTestVmPaths(dataDir, 'birch');

  mkdirSync(paths.runDir, { recursive: true });

  const fixture =
    backend === 'linux' ? createLinux(paths.apiSocket) : createStub(dataDir, paths.apiSocket);

  const root = fixture.root;
  const pid = fixture.pid;
  const startTicks = fixture.startTicks;
  const cgroups = createCpuCgroups({ root });
  const initial = cgroups.setup('birch', { limit: 1, weight: 100 }, 1024);

  invariant(initial !== null);
  writeFileSync(initial.procsPath, String(pid));

  const record = {
    vmId: 'v_leaf',
    impId: 'birch',
    jailUid: null,
    jailer: null,
    pageHandler: null,
    apiSocket: paths.apiSocket,
  };

  writeGroupRecord(paths, { ...record, vmm: { pid, startTicks } });

  const run = async (action: 'before' | 'after' | 'replay' | 'stale') => {
    const prefix =
      backend === 'linux' && action === 'replay'
        ? ['unshare', '--mount', '--propagation', 'private']
        : [];

    const child = Bun.spawn(
      [
        ...prefix,
        process.execPath,
        join(import.meta.dir, 'run-host-replay.ts'),
        dataDir,
        root,
        backend,
        action,
      ],
      { stdout: 'pipe', stderr: 'inherit', env: { ...process.env, TMPDIR: dataDir } },
    );

    const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);

    if (action === 'before' || action === 'after') {
      invariant(child.signalCode === 'SIGKILL');

      return null;
    }

    invariant(status === 0);

    const result: unknown = JSON.parse(output);

    return result;
  };

  await run(moment);

  const read = (file: string) => readFileSync(join(root, 'imps/birch', file), 'utf8').trim();
  const cut = { cpu: read('cpu.max'), weight: read('cpu.weight'), memory: read('memory.max') };

  const replay = await run('replay');

  writeGroupRecord(paths, { ...record, vmm: { pid, startTicks: startTicks + 1 } });

  const stale = await run('stale');

  const common = {
    boot: expect.any(String),
    fault: { vmIDs: ['v_leaf'] },
    kills: 0,
    pool:
      backend === 'linux'
        ? { totalMib: expect.any(Number), freeMib: expect.any(Number) }
        : { totalMib: 200, freeMib: 120 },
  };

  const memory = { ramMib: expect.any(Number), poolMib: 0 };

  const good = {
    ...common,
    cheap: backend === 'linux' ? memory : { ramMib: 11, poolMib: 2 },
    exact: backend === 'linux' ? memory : { ramMib: 7, poolMib: 2 },
    temporary: backend === 'linux' ? memory : { ramMib: 7, poolMib: 2 },
    usage:
      backend === 'linux'
        ? {
            cpuMs: expect.any(Number),
            throttledMs: expect.any(Number),
            sentBytes: expect.any(Number),
            receivedBytes: expect.any(Number),
          }
        : { cpuMs: 2.011, throttledMs: 0.405, receivedBytes: 725, sentBytes: 1024 },
  };

  const gone = { ...common, cheap: null, exact: null, temporary: null, usage: null };

  expect({
    cut,
    replay,
    stale,
    weight: read('cpu.weight'),
    memory: read('memory.max'),
  }).toStrictEqual({
    cut:
      moment === 'before'
        ? { cpu: '100000 100000', weight: '100', memory: '1342177280' }
        : { cpu: '50000 100000', weight: '220', memory: '1342177280' },
    replay: {
      first: good,
      second: good,
      wrongOwner: null,
      current: '50000 100000',
      refused: [
        'cpu.weight',
        'cpu.max',
        'memory.max',
        'memory.high',
        'memory.swap.max',
        'memory.oom.group',
      ],
    },
    stale: { first: gone, second: gone, wrongOwner: null, current: '50000 100000', refused: [] },
    weight: '220',
    memory: '805306368',
  });
}

function createLinux(socket: string) {
  const cleanup = new AsyncDisposableStack();

  onTestFinished(() => cleanup.disposeAsync());

  const root = mkdtempSync('/sys/fs/cgroup/host-driver-');

  cleanup.defer(() => {
    rmdirSync(root);
  });

  writeFileSync(join(root, 'cgroup.subtree_control'), '+cpu +memory');

  const imps = join(root, 'imps');

  mkdirSync(imps);

  cleanup.defer(() => {
    rmdirSync(imps);
  });

  writeFileSync(join(imps, 'cgroup.subtree_control'), '+cpu +memory');

  const group = join(imps, 'birch');

  mkdirSync(group);

  cleanup.defer(() => {
    rmdirSync(group);
  });

  const child = Bun.spawn([process.execPath, '-e', 'await Bun.stdin.text()', socket], {
    stdin: 'pipe',
    stderr: 'inherit',
  });

  cleanup.defer(async () => {
    child.kill('SIGKILL');

    await child.exited;
  });

  const pid = child.pid;
  const startTicks = readStartTicks(pid);

  invariant(startTicks !== null);

  return { root, pid, startTicks };
}

function createStub(dataDir: string, socket: string) {
  const root = join(dataDir, 'groups');
  const processDir = join(dataDir, 'proc/42');
  const boot = join(dataDir, 'proc/sys/kernel/random');
  const network = join(dataDir, 'sys/class/net/lo/statistics');
  const pool = join(dataDir, 'sys/kernel/mm/hugepages/hugepages-2048kB');
  const group = join(root, 'imps/birch');

  for (const directory of [processDir, boot, network, pool, group]) {
    mkdirSync(directory, { recursive: true });
  }

  writeFileSync(join(root, 'imps/cgroup.subtree_control'), 'cpu memory hugetlb');
  writeFileSync(join(group, 'memory.events'), 'oom_kill 0\n');
  writeFileSync(join(group, 'cpu.stat'), 'usage_usec 2011\nthrottled_usec 405\n');
  writeFileSync(join(processDir, 'cmdline'), `vmm\0${socket}\0`);
  writeFileSync(join(processDir, 'stat'), `42 (vmm) S ${'0 '.repeat(18)}44`);

  writeFileSync(
    join(processDir, 'status'),
    'RssAnon: 8192 kB\nRssShmem: 1024 kB\nHugetlbPages: 2048 kB\n',
  );

  writeFileSync(join(processDir, 'smaps_rollup'), 'Pss_Anon: 4096 kB\nPss_Shmem: 1024 kB\n');
  writeFileSync(join(boot, 'boot_id'), '087c7371-c49d-4598-9c38-832f3b14a31c');
  writeFileSync(join(network, 'rx_bytes'), '1024');
  writeFileSync(join(network, 'tx_bytes'), '725');
  writeFileSync(join(pool, 'nr_hugepages'), '100');
  writeFileSync(join(pool, 'free_hugepages'), '66');
  writeFileSync(join(pool, 'resv_hugepages'), '6');

  return { root, pid: 42, startTicks: 44 };
}
