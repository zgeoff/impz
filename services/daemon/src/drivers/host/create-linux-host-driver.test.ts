import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHostReplay } from '../../test-utils/host/check-host-replay';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { writeGroupRecord } from '../../vm/backends/firecracker/group-record';
import { createLinuxHostDriver } from './create-linux-host-driver';

function setupTest() {
  const root = mkdtempSync(join(tmpdir(), 'host-limits-'));

  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const group = join(root, 'imps/willow');

  mkdirSync(group, { recursive: true });
  writeFileSync(join(root, 'imps/cgroup.subtree_control'), 'cpu memory');
  writeFileSync(join(group, 'cgroup.procs'), '80');

  const paths = buildTestVmPaths(root, 'willow');
  const procRoot = join(root, 'proc');
  const processDir = join(procRoot, '80');

  mkdirSync(processDir, { recursive: true });
  mkdirSync(paths.runDir, { recursive: true });

  writeGroupRecord(paths, {
    impId: 'willow',
    vmId: 'v_maple',
    vmm: { pid: 80, startTicks: 55 },
    apiSocket: paths.apiSocket,
    jailUid: null,
    jailer: null,
    pageHandler: null,
  });

  const writeState = (state: string) => {
    writeFileSync(join(processDir, 'stat'), `80 (vmm) ${state} ${'0 '.repeat(18)}55`);
  };

  writeState('S');
  writeFileSync(join(processDir, 'cmdline'), `vmm\0${paths.apiSocket}\0`);
  writeFileSync(join(group, 'cpu.stat'), 'usage_usec 6000\nthrottled_usec 2000\n');

  const cgroups = createCpuCgroups({ root, procRoot });

  const host = createLinuxHostDriver({
    dataDir: root,
    procRoot,
    cgroups,
    ksmHeadroomPercent: null,
  });

  return { group, processDir, writeState, host, driver: host.forVM('v_maple') };
}

test('it restores limits and rejects a reused PID after a kill before the stub write', async () => {
  await checkHostReplay('stub', 'before');
});

test('it restores limits and rejects a reused PID after a kill after the stub write', async () => {
  await checkHostReplay('stub', 'after');
});

test.each([
  'cpu.max',
  'cpu.weight',
  'memory.max',
  'memory.high',
  'memory.swap.max',
  'memory.oom.group',
])('it rejects a limit when Linux refuses the write to %s', async (file) => {
  const ctx = setupTest();

  mkdirSync(join(ctx.group, file));

  await expect(
    ctx.driver.setLimits('willow', { cpuWeight: 315, cpuLimit: 0.75, memoryMib: 4096 }),
  ).rejects.toMatchObject({ code: 'EISDIR' });
});

test('it refuses to set limits on a helper in place of the VM', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.group, 'cgroup.procs'), '81');

  await expect(ctx.driver.setLimits('willow', { cpuWeight: 415, cpuLimit: 1 })).rejects.toThrow(
    'No CPU cgroup',
  );
});

test.each(['Z', 'X'])('it rejects usage from a dead VM in state %s', async (state) => {
  const ctx = setupTest();

  ctx.writeState(state);

  const result = await ctx.host.readUsage('v_maple', 'willow', () => ({ rxBytes: 1, txBytes: 2 }));

  expect(result).toBeNull();
});

test('it rejects a process whose command line names a different VM socket', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.processDir, 'cmdline'), 'another-socket');

  const result = await ctx.host.readUsage('v_maple', 'willow', () => ({ rxBytes: 1, txBytes: 2 }));

  expect(result).toBeNull();
});

test('it keeps CPU counters when the network reading is missing', async () => {
  const ctx = setupTest();

  const result = await ctx.host.readSample('v_maple', 'willow', () => null);

  expect(result).toStrictEqual({
    source: 'cgroup',
    cpuMs: 6,
    throttledMs: 2,
    network: null,
  });
});
