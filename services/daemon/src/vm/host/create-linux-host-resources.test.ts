import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFirecrackerHandle } from '../../core/drivers/vm/vm-handle';
import { buildStubCpuCgroups } from '../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import type { CpuCgroups } from '../backends/firecracker/cpu-cgroups';
import { createGroupIndex } from '../backends/firecracker/create-group-index';
import { writeGroupRecord } from '../backends/firecracker/group-record';
import { createLinuxHostResources } from './create-linux-host-resources';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-host-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'imp1');
  const procRoot = join(directory, 'proc');

  mkdirSync(paths.runDir, { recursive: true });
  mkdirSync(join(procRoot, '42', 'task', '42'), { recursive: true });
  mkdirSync(join(procRoot, '42', 'task', '43'), { recursive: true });

  // the fields of /proc stat from field 3: utime is the 12th and stime the 13th of them
  const fields = ['S', ...Array.from({ length: 19 }, () => '0')];

  fields[11] = '100';
  fields[12] = '50';

  // field 22, the start time, is the 20th of them
  fields[19] = '1';

  writeFileSync(join(procRoot, '42', 'stat'), `42 (firecracker) ${fields.join(' ')}`);
  writeFileSync(join(procRoot, '42', 'cmdline'), `firecracker\0--api-sock\0${paths.apiSocket}\0`);
  writeFileSync(join(procRoot, 'cpuinfo'), 'model name\t: Test CPU\n');

  const groups = createGroupIndex(directory);

  const createHost = (cgroups: CpuCgroups) =>
    createLinuxHostResources({
      dataDir: directory,
      groups,
      cgroups,
      ksmHeadroomPercent: null,
      procRoot,
      sysRoot: join(directory, 'sys'),
    });

  const host = createHost(buildStubCpuCgroups().cgroups);

  const writeRecord = (startTicks = 1) => {
    writeGroupRecord(paths, {
      impId: 'imp1',
      vmId: 'v_known',
      jailUid: null,
      vmm: { pid: 42, startTicks },
      jailer: null,
      pageHandler: null,
      apiSocket: paths.apiSocket,
    });
  };

  const writeStartTicks = (startTicks: number) => {
    const replacement = [...fields];

    replacement[19] = String(startTicks);

    writeFileSync(join(procRoot, '42', 'stat'), `42 (firecracker) ${replacement.join(' ')}`);
  };

  return { host, createHost, groups, paths, writeRecord, writeStartTicks, procRoot };
}

test('it reads the CPU ticks of the process that a handle names through its group record', async () => {
  const ctx = setupTest();

  ctx.writeRecord();

  const ticks = await ctx.host.readCpuTicks(buildFirecrackerHandle('v_known'));

  expect(ticks).toBe(150);
});

test('it lists the thread IDs of the process that a handle names', async () => {
  const ctx = setupTest();

  ctx.writeRecord();

  const threads = await ctx.host.threads?.readThreadIds(buildFirecrackerHandle('v_known'));

  expect(threads?.toSorted((left, right) => left - right)).toStrictEqual([42, 43]);
});

test('it reads nothing for a handle that no group record names', async () => {
  const ctx = setupTest();

  ctx.writeRecord();

  const unknown = buildFirecrackerHandle('v_unknown');

  const ticks = await ctx.host.readCpuTicks(unknown);
  const ram = await ctx.host.readVmRam(unknown);
  const threads = await ctx.host.threads?.readThreadIds(unknown);

  expect([ticks, ram, threads]).toStrictEqual([null, null, []]);
});

test('it reads nothing for a handle whose process has another start time than its record, such as a pid that came round', async () => {
  const ctx = setupTest();

  ctx.writeRecord(0);

  const handle = buildFirecrackerHandle('v_known');

  const ticks = await ctx.host.readCpuTicks(handle);
  const threads = await ctx.host.threads?.readThreadIds(handle);

  expect([ticks, threads]).toStrictEqual([null, []]);
});

test('it reads nothing when the pid comes round to another process while a KSM read is in flight', async () => {
  const ctx = setupTest();

  ctx.writeRecord();

  writeFileSync(join(ctx.procRoot, '42', 'ksm_stat'), 'ksm_merge_any yes\n');

  const checking = ctx.host.ksm?.checkGuestMerge?.(buildFirecrackerHandle('v_known'));

  ctx.writeStartTicks(7);

  const merge = await checking;

  expect(merge).toBeNull();
});

test('it reads the CPU model from the proc root it was given', async () => {
  const ctx = setupTest();

  const info = await ctx.host.readCpuInfo();

  expect(info).toBe('model name\t: Test CPU\n');
});

test('it counts no KSM headroom when the host keeps none', async () => {
  const ctx = setupTest();

  ctx.writeRecord();

  const headroomMib = await ctx.host.readHeadroomMib([buildFirecrackerHandle('v_known')]);

  expect(headroomMib).toBe(0);
});

test('it measures held huge pages for a VM known only by its temporary ID', async () => {
  const ctx = setupTest();
  const handle = buildFirecrackerHandle('process:42:1');

  ctx.groups.replaceSightings(
    new Map([[handle.vmId, { pid: 42, startTicks: 1, apiSocket: ctx.paths.apiSocket }]]),
  );

  writeFileSync(join(ctx.procRoot, '42', 'status'), 'HugetlbPages:\t524288 kB\n');

  const heldMib = await ctx.host.hugePages.readHugetlbMib(handle);

  expect(heldMib).toBe(512);
});

test('it discards held huge pages if a sighted VM PID is reused during the read', async () => {
  const ctx = setupTest();
  const handle = buildFirecrackerHandle('process:42:1');

  ctx.groups.replaceSightings(
    new Map([[handle.vmId, { pid: 42, startTicks: 1, apiSocket: ctx.paths.apiSocket }]]),
  );

  writeFileSync(join(ctx.procRoot, '42', 'status'), 'HugetlbPages:\t524288 kB\n');

  const reading = ctx.host.hugePages.readHugetlbMib(handle);

  ctx.writeStartTicks(7);

  const heldMib = await reading;

  expect(heldMib).toBeNull();
});

test.each([
  {
    title: 'a VM whose cgroup was charged for every page it holds',
    chargesMib: [256, 256],
    expected: true,
  },
  {
    title: 'no VM that holds pages its cgroup was never charged for',
    chargesMib: [128, 128],
    expected: false,
  },
  {
    title: 'no VM whose charge rose while its pages were counted',
    chargesMib: [128, 256],
    expected: false,
  },
  { title: 'no VM that runs outside its cgroup', chargesMib: [null, null], expected: false },
])('it finds $title capped', async (row) => {
  const ctx = setupTest();

  ctx.writeRecord();

  writeFileSync(
    join(ctx.procRoot, '42', 'cmdline'),
    `firecracker\0--api-sock\0${ctx.paths.apiSocket}\0`,
  );

  writeFileSync(join(ctx.procRoot, '42', 'status'), 'HugetlbPages:\t  262144 kB\n');

  const charges = [...row.chargesMib];

  const host = ctx.createHost({
    ...buildStubCpuCgroups({ isPoolCapEnforced: true }).cgroups,
    readPoolMib: () => charges.shift() ?? null,
  });

  const isCapped = await host.poolCap?.probeCapped('imp1', buildFirecrackerHandle('v_known'));

  expect(isCapped).toBe(row.expected);
});
