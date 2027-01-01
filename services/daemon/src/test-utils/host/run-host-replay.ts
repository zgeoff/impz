import { mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { toSettledResult } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import * as z from 'zod';
import { createHostFaultReader } from '../../drivers/host/create-host-fault-reader';
import { createLinuxHostDriver } from '../../drivers/host/create-linux-host-driver';
import { readGuestNetBytes } from '../../drivers/network/read-guest-net-bytes';
import { readImpById } from '../../platform/db/list-imps';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { createGroupIndex } from '../../vm/backends/firecracker/create-group-index';
import { createKernelOopsWatch } from '../../vm/host/create-kernel-oops-watch';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createImp } from '../platform/create-imp';
import { seedImpFact } from '../platform/seed-imp-fact';
import { buildTestVmPaths } from '../vm/build-test-vm-paths';

const [dataDir, root, backend, moment] = z
  .tuple([
    z.string(),
    z.string(),
    z.enum(['stub', 'linux']),
    z.enum(['before', 'after', 'replay', 'stale']),
  ])
  .parse(process.argv.slice(2));

const procRoot = backend === 'linux' ? '/proc' : join(dataDir, 'proc');
const sysRoot = backend === 'linux' ? '/sys' : join(dataDir, 'sys');
const cgroups = createCpuCgroups({ root, procRoot });
const groups = createGroupIndex(dataDir);

const host = createLinuxHostDriver({
  groups,
  dataDir,
  cgroups,
  ksmHeadroomPercent: null,
  procRoot,
  sysRoot,
});

const watch = createKernelOopsWatch(
  join(dataDir, 'taint'),
  () => 0,
  join(procRoot, 'sys/kernel/random/boot_id'),
  { pidNamespacePath: join(dataDir, 'namespace'), kmsgPath: join(dataDir, 'kmsg') },
);

const faults = createHostFaultReader(watch);

invariant(watch.readFlag() === 'set');
faults.kernelOops.sampleOopsOwners?.((thread) => (thread === 73 ? ['v_leaf'] : []));
const limits = { cpuLimit: 0.5, cpuWeight: 220, memoryMib: 512 };

async function runImpd() {
  await using stack = new AsyncDisposableStack();

  const stateDir = join(dataDir, 'daemon');
  const paths = buildTestVmPaths(stateDir, 'birch');

  mkdirSync(paths.runDir, { recursive: true });

  const pid = Number(readFileSync(join(root, 'imps/birch/cgroup.procs'), 'utf8').trim());

  invariant(Number.isSafeInteger(pid) && pid > 0);

  const ctx = await startTestImpd(stack, {
    dataDir: stateDir,
    survivingVM: { paths, vmId: 'v_leaf' },
    openDatabase: async (now) => {
      const db = await openSharedDatabase(join(dataDir, 'host.sqlite'));

      if (moment !== 'replay') {
        const diskBytes = 1024 ** 2;
        const storage = createXfsBackend({ dataDir: stateDir, run: runCommand, now });

        await storage.createImpDisk('birch', { kind: 'empty' });

        truncateSync(storage.resolveImpPaths('birch').disk, diskBytes);

        await createImp(
          db,
          buildMockNewImp({
            id: 'birch',
            name: 'birch',
            memoryMib: 1024,
            diskBytes,
            cpu: { limit: 1, weight: 100 },
          }),
        );

        await seedImpFact(db, 'birch', {
          kind: 'running',
          how: 'booted',
          vmID: 'v_leaf',
          bootID: null,
          cause: 'start',
          firecrackerVersion: 'v1.17.0',
          identityReset: false,
          detail: {},
        });
      }

      return db;
    },
    cgroups: {
      ...cgroups,
      adopt: (id, _pid, cpu, memory) => {
        cgroups.adopt(id, pid, cpu, memory);
      },
    },
    boundaries: {
      host: {
        setLimits: async (id, vmID, cpu) => {
          if (moment === 'before') {
            process.kill(process.pid, 'SIGKILL');
          }

          await host.forVM(vmID).setLimits(id, { cpuLimit: cpu.limit, cpuWeight: cpu.weight });

          if (moment === 'after') {
            process.kill(process.pid, 'SIGKILL');
          }
        },
      },
    },
  });

  const row = await readImpById(ctx.db, 'birch');

  const expected =
    moment === 'replay'
      ? { limit: 0.5, weight: 220, max: '50000 100000' }
      : { limit: 1, weight: 100, max: '100000 100000' };

  invariant(row?.state === 'running');
  invariant(row.cpu.limit === expected.limit && row.cpu.weight === expected.weight);
  invariant(readFileSync(join(root, 'imps/birch/cpu.max'), 'utf8').trim() === expected.max);

  invariant(
    readFileSync(join(root, 'imps/birch/cpu.weight'), 'utf8').trim() === String(expected.weight),
  );

  if (moment !== 'replay') {
    await ctx.client.imps.update({ name: 'birch', cpuLimit: 0.5, cpuWeight: 220 });
  }
}

if (moment !== 'stale') {
  await runImpd();
}

function readRawNetwork(device: string) {
  const statistics = join(sysRoot, 'class/net', device, 'statistics');

  return {
    sent: Number(readFileSync(join(statistics, 'rx_bytes'), 'utf8')),
    received: Number(readFileSync(join(statistics, 'tx_bytes'), 'utf8')),
  };
}

function readCpu() {
  const stat = readFileSync(join(root, 'imps/birch/cpu.stat'), 'utf8');

  const values = new Map(
    stat
      .trim()
      .split('\n')
      .map((line) => line.split(' ', 2))
      .map((pair) => [pair[0], Number(pair[1])] as const),
  );

  return {
    usage: Number(values.get('usage_usec')) / 1000,
    throttled: Number(values.get('throttled_usec')) / 1000,
  };
}

async function readHost() {
  const record = groups.read('v_leaf');

  invariant(record?.vmm);

  groups.replaceSightings(new Map([['temporary', { ...record.vmm, apiSocket: record.apiSocket }]]));

  const temporary = await host.driver.readVmMemory('temporary', 'exact');
  const cheap = await host.driver.readVmMemory('v_leaf', 'cheap');
  const exact = await host.driver.readVmMemory('v_leaf', 'exact');

  const device = readdirSync(join(sysRoot, 'class/net')).find((name) => {
    const bytes = readRawNetwork(name);

    return bytes.sent !== bytes.received;
  });

  invariant(device !== undefined);

  const beforeNetwork = readRawNetwork(device);
  const beforeCpu = readCpu();

  const usage = await host.readUsage('v_leaf', 'birch', () => readGuestNetBytes(device, sysRoot));

  if (moment === 'replay') {
    const afterNetwork = readRawNetwork(device);
    const afterCpu = readCpu();

    invariant(usage !== null);
    invariant(usage.sentBytes >= beforeNetwork.sent && usage.sentBytes <= afterNetwork.sent);

    invariant(
      usage.receivedBytes >= beforeNetwork.received && usage.receivedBytes <= afterNetwork.received,
    );

    invariant(usage.cpuMs >= beforeCpu.usage && usage.cpuMs <= afterCpu.usage);
    invariant(usage.throttledMs >= beforeCpu.throttled && usage.throttledMs <= afterCpu.throttled);
  }

  const pool = host.driver.readPoolMib();
  const boot = faults.driver.readBootID();
  const fault = faults.driver.readKernelFault();
  const kills = host.driver.readOomKills('birch');

  return { cheap, exact, temporary, usage, pool, boot, fault, kills };
}

function runMount(argv: string[]) {
  const child = Bun.spawnSync(argv, { stderr: 'inherit' });

  invariant(child.exitCode === 0);
}

async function checkRefusal(file: string) {
  const path = join(root, 'imps/birch', file);

  if (backend === 'linux') {
    runMount(['mount', '--bind', path, path]);
    runMount(['mount', '-o', 'remount,bind,ro', path]);
  } else {
    renameSync(path, `${path}.saved`);
    mkdirSync(path);
  }

  try {
    const outcome = await toSettledResult(host.forVM('v_leaf').setLimits('birch', limits));

    invariant(
      outcome.status === 'rejected' &&
        outcome.reason instanceof Error &&
        outcome.reason.message.includes(file),
    );

    return file;
  } finally {
    if (backend === 'linux') {
      runMount(['umount', path]);
    } else {
      rmdirSync(path);
      renameSync(`${path}.saved`, path);
    }
  }
}

async function checkReplacement() {
  const record = groups.read('v_leaf');
  const paths = buildTestVmPaths(dataDir, 'birch');

  invariant(record !== null && record.vmm !== null);

  const memory = host.driver.readVmMemory('v_leaf', 'exact');
  const usage = host.readUsage('v_leaf', 'birch', () => ({ rxBytes: 10, txBytes: 20 }));

  groups.write(paths, { ...record, vmId: 'v_replacement' });

  const readings = await Promise.all([memory, usage]);

  invariant(readings[0] === null && readings[1] === null);

  const cap = host.driver.capPoolMib;

  if (cap !== null) {
    const applied = cap('birch', 256, 'v_replacement');
    const lifted = cap('birch', null, 'v_leaf');
    const written = readFileSync(join(root, 'imps/birch/hugetlb.2MB.max'), 'utf8').trim();

    invariant(applied && !lifted && written === String(256 * 1024 * 1024));
  }

  groups.write(paths, record);
}

const first = await readHost();

const refused: string[] = [];

if (moment === 'replay') {
  await host.forVM('v_leaf').setLimits('birch', limits);
  await host.forVM('v_leaf').setLimits('birch', { cpuLimit: 0.5, cpuWeight: 220 });

  await checkReplacement();

  for (const file of [
    'cpu.weight',
    'cpu.max',
    'memory.max',
    'memory.high',
    'memory.swap.max',
    'memory.oom.group',
  ]) {
    const refusal = await checkRefusal(file);

    refused.push(refusal);
  }
}

const second = await readHost();
const missing = await toSettledResult(host.forVM('v_leaf').setLimits('missing', limits));

const wrongOwner = await host.readUsage('v_leaf', 'another', () =>
  readGuestNetBytes('lo', sysRoot),
);

if (moment === 'stale') {
  const stale = await toSettledResult(
    host.forVM('v_leaf').setLimits('birch', { cpuLimit: 2, cpuWeight: 100 }),
  );

  invariant(stale.status === 'rejected');
}

const current = readFileSync(join(root, 'imps/birch/cpu.max'), 'utf8').trim();

invariant(missing.status === 'rejected');

console.log(JSON.stringify({ first, second, wrongOwner, current, refused }));
