import { expect, mock, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import {
  buildMemoryMax,
  createCpuCgroups,
  formatCpuMax,
  parseCpuStat,
  parseOomKills,
} from './cpu-cgroups';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-cgroups-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const root = join(directory, 'cgroup');
  const procRoot = join(directory, 'proc');

  mkdirSync(join(root, 'imps'), { recursive: true });
  mkdirSync(procRoot);

  const logs = captureImpdLogs();

  return { root, procRoot, logs };
}

test.each([
  ['no limit', null, 'max 100000'],
  ['1.5 CPUs', 1.5, '150000 100000'],
  ['0.1 CPUs', 0.1, '10000 100000'],
])('#formatCpuMax writes %s as microseconds of each 100 ms period', (_label, limit, cpuMax) => {
  expect(formatCpuMax(limit)).toBe(cpuMax);
});

test('#parseCpuStat reads usage and throttled time from cpu.stat', () => {
  expect(
    parseCpuStat('usage_usec 1029646\nuser_usec 1025746\nnr_throttled 20\nthrottled_usec 970041\n'),
  ).toStrictEqual({ usageUsec: 1_029_646, throttledUsec: 970_041 });
});

test('#parseCpuStat reads nothing from an empty cpu.stat', () => {
  expect(parseCpuStat('')).toBeNull();
});

test.each([
  ['a 512 MiB guest 256 MiB more', 512, 768],
  ['a 2 GiB guest 256 MiB more', 2048, 2304],
  ['an 8 GiB guest an eighth more', 8192, 9216],
])('#buildMemoryMax allows %s', (_label, memoryMib, maxMib) => {
  expect(buildMemoryMax(memoryMib)).toBe(String(maxMib * 1024 * 1024));
});

test('#parseOomKills reads oom_kill from memory.events', () => {
  expect(parseOomKills('oom 0\noom_kill 2\noom_group_kill 1\n')).toBe(2);
});

test('#parseOomKills reads nothing from an empty memory.events', () => {
  expect(parseOomKills('')).toBeNull();
});

test('#setup gives a VM a cgroup with its CPU limit and weight', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: 0.5, weight: 200 }, 512);

  expect(cgroup?.procsPath).toBe(join(ctx.root, 'imps', 'a', 'cgroup.procs'));
  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.max'), 'utf8')).toBe('50000 100000');
  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.weight'), 'utf8')).toBe('200');
});

test('#liftLimit lifts the CPU limit while a snapshot is made', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: 0.5, weight: 200 }, 512);

  invariant(cgroup);

  cgroup.liftLimit();

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.max'), 'utf8')).toBe('max 100000');
});

test('#applyLimit puts the CPU limit back after a snapshot', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: 0.5, weight: 200 }, 512);

  invariant(cgroup);

  cgroup.liftLimit();
  cgroup.applyLimit();

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.max'), 'utf8')).toBe('50000 100000');
});

test('#apply changes the CPU limit and weight of a running VM', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: 0.5, weight: 200 }, 512);
  cgroups.apply('a', { limit: null, weight: 50 });

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.max'), 'utf8')).toBe('max 100000');
  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cpu.weight'), 'utf8')).toBe('50');
});

test('#setup writes nothing when the cpu controller is not handed down', () => {
  const ctx = setupTest();
  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: 1, weight: 100 }, 512);

  expect(cgroups.isEnforced).toBeFalse();
  expect(cgroup).toBeNull();
  expect(existsSync(join(ctx.root, 'imps', 'a'))).toBeFalse();
});

test('#setup logs a cgroup it cannot write and gives the VM none', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');
  mkdirSync(join(ctx.root, 'imps', 'a', 'cpu.weight'), { recursive: true });

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const lines = captureImpdLogs();
  const cgroup = cgroups.setup('a', { limit: 1, weight: 100 }, 512);

  expect(cgroup).toBeNull();

  expect(lines).toStrictEqual([
    `WARNING impd.cgroup cgroup a: EISDIR: illegal operation on a directory, open '${join(ctx.root, 'imps', 'a', 'cpu.weight')}'; this VM runs unlimited`,
  ]);
});

test('#removeOrphans finds nothing to sweep when the cpu controller is not handed down', () => {
  const ctx = setupTest();

  mkdirSync(join(ctx.root, 'imps', 'orphan'));

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  expect(cgroups.removeOrphans(new Set())).toStrictEqual([]);
});

test('#adopt moves a re-adopted VM that is elsewhere into its cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');
  mkdirSync(join(ctx.procRoot, '10'));
  writeFileSync(join(ctx.procRoot, '10', 'cgroup'), '0::/init\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.adopt('a', 10, { limit: 1, weight: 100 }, 512);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cgroup.procs'), 'utf8')).toBe('10');
});

test('#adopt leaves a re-adopted VM that is already in its cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');
  mkdirSync(join(ctx.procRoot, '11'));
  writeFileSync(join(ctx.procRoot, '11', 'cgroup'), '0::/imps/b\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.adopt('b', 11, { limit: 1, weight: 100 }, 512);

  expect(existsSync(join(ctx.root, 'imps', 'b'))).toBeFalse();
});

test('#remove takes an empty cgroup', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('gone', { limit: null, weight: 100 }, 512);

  // a real cgroup's files vanish with it; a temp dir needs them removed to be
  // empty
  rmSync(join(ctx.root, 'imps', 'gone', 'cpu.max'));
  rmSync(join(ctx.root, 'imps', 'gone', 'cpu.weight'));

  await cgroups.remove('gone');

  expect(existsSync(join(ctx.root, 'imps', 'gone'))).toBeFalse();
  expect(ctx.logs).toStrictEqual([]);
});

test('#remove does nothing for a cgroup it never made', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  await cgroups.remove('never-made');

  expect(ctx.logs).toStrictEqual([]);
});

test('#remove logs a cgroup that still holds a VM and keeps it', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  // rmdir refuses a temp dir that holds files, as the kernel refuses a cgroup
  // that holds a process
  cgroups.setup('busy', { limit: null, weight: 100 }, 512);

  await cgroups.remove('busy');

  expect(ctx.logs).toHaveLength(1);
  expect(ctx.logs[0]).toStartWith('WARNING impd.cgroup cgroup busy: remove:');
  expect(existsSync(join(ctx.root, 'imps', 'busy'))).toBeTrue();
});

test('#remove tries a busy cgroup again until the kernel lets it go', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const sleeps: number[] = [];

  // the kernel answers EBUSY for a moment after the VM in a cgroup exits
  const rmdir = mock(rmdirSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
  });

  const cgroups = createCpuCgroups({
    root: ctx.root,
    procRoot: ctx.procRoot,
    rmdir,
    sleep: (durationMs) => {
      sleeps.push(durationMs);

      return Promise.resolve();
    },
  });

  mkdirSync(join(ctx.root, 'imps', 'held'));

  await cgroups.remove('held');

  expect(existsSync(join(ctx.root, 'imps', 'held'))).toBeFalse();
  expect(sleeps).toStrictEqual([50]);
  expect(ctx.logs).toStrictEqual([]);
});

test('#remove logs a cgroup that stays busy past the last try and keeps it', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const sleeps: number[] = [];

  const cgroups = createCpuCgroups({
    root: ctx.root,
    procRoot: ctx.procRoot,
    rmdir: () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' });
    },
    sleep: (durationMs) => {
      sleeps.push(durationMs);

      return Promise.resolve();
    },
  });

  mkdirSync(join(ctx.root, 'imps', 'held'));

  await cgroups.remove('held');

  expect(sleeps).toHaveLength(39);

  expect(ctx.logs).toStrictEqual([
    'WARNING impd.cgroup cgroup held: remove: EBUSY: resource busy or locked, rmdir',
  ]);

  expect(existsSync(join(ctx.root, 'imps', 'held'))).toBeTrue();
});

test('#removeOrphans takes the empty cgroups of imps it does not know', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');
  mkdirSync(join(ctx.root, 'imps', 'orphan'));

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const removed = cgroups.removeOrphans(new Set(['kept']));

  expect(removed).toStrictEqual(['orphan']);
  expect(existsSync(join(ctx.root, 'imps', 'orphan'))).toBeFalse();
});

test('#removeOrphans never takes the cgroup of an imp it knows', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');
  mkdirSync(join(ctx.root, 'imps', 'kept'));

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.removeOrphans(new Set(['kept']));

  expect(existsSync(join(ctx.root, 'imps', 'kept'))).toBeTrue();
});

test('#setup lets a VM use its memory and 256 MiB more, never swap, and die whole', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(cgroups.isMemoryEnforced).toBeTrue();

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(1280 * 1024 * 1024),
  );

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.high'), 'utf8')).toBe('max');
  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.swap.max'), 'utf8')).toBe('0');
  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.oom.group'), 'utf8')).toBe('1');
});

test('#liftMemoryLimit takes memory.max off a running VM', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  invariant(cgroup);
  writeFileSync(cgroup.procsPath, '123\n');

  cgroup.liftMemoryLimit();

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe('max');
});

test('#setup keeps the memory limit lifted for a VM that still runs, after a restart of impd too', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  invariant(cgroup);
  writeFileSync(cgroup.procsPath, '123\n');

  cgroup.liftMemoryLimit();

  createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot }).setup(
    'a',
    { limit: null, weight: 100 },
    1024,
  );

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe('max');
});

test('#setGuestMib keeps the memory limit lifted for a VM that still runs', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  invariant(cgroup);
  writeFileSync(cgroup.procsPath, '123\n');

  cgroup.liftMemoryLimit();
  cgroups.setGuestMib('a', 2048);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe('max');
});

test('#setup puts memory.max back for the next VM', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  invariant(cgroup);
  writeFileSync(cgroup.procsPath, '123\n');

  cgroup.liftMemoryLimit();

  writeFileSync(cgroup.procsPath, '');

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(1280 * 1024 * 1024),
  );
});

test('#liftMemoryLimit writes nothing without the memory controller', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  invariant(cgroup);

  cgroup.liftMemoryLimit();

  expect(existsSync(join(ctx.root, 'imps', 'a', 'memory.max'))).toBeFalse();
});

test('#setup writes only the CPU settings without the memory controller', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(cgroups.isMemoryEnforced).toBeFalse();
  expect(existsSync(join(ctx.root, 'imps', 'a', 'memory.max'))).toBeFalse();
});

test('#readOomKills reads the OOM kills of a VM cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  writeFileSync(
    join(ctx.root, 'imps', 'a', 'memory.events'),
    'low 0\nhigh 3\nmax 1\noom 1\noom_kill 1\n',
  );

  expect(cgroups.readOomKills('a')).toBe(1);
});

test('#readOomKills reads nothing for a cgroup it never made', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  expect(cgroups.readOomKills('never-made')).toBeNull();
});

test('#probeOomKillSinceStart counts no kill an older VM left in a kept cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');
  mkdirSync(join(ctx.root, 'imps', 'a'));
  writeFileSync(join(ctx.root, 'imps', 'a', 'memory.events'), 'oom 1\noom_kill 1\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(cgroups.probeOomKillSinceStart('a')).toBeFalse();
});

test('#probeOomKillSinceStart counts no kill before the VM starts', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');
  mkdirSync(join(ctx.root, 'imps', 'a'));
  writeFileSync(join(ctx.root, 'imps', 'a', 'memory.events'), 'oom 1\noom_kill 1\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  expect(cgroups.probeOomKillSinceStart('a')).toBeFalse();
});

test('#probeOomKillSinceStart counts a kill that rose after the VM started', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');
  mkdirSync(join(ctx.root, 'imps', 'a'));
  writeFileSync(join(ctx.root, 'imps', 'a', 'memory.events'), 'oom 1\noom_kill 1\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  writeFileSync(join(ctx.root, 'imps', 'a', 'memory.events'), 'oom 2\noom_kill 2\n');

  expect(cgroups.probeOomKillSinceStart('a')).toBeTrue();
});

test('#probeOomKillSinceStart counts from the adopt for a re-adopted VM in its cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');
  mkdirSync(join(ctx.root, 'imps', 'a'));
  writeFileSync(join(ctx.root, 'imps', 'a', 'memory.events'), 'oom 2\noom_kill 2\n');
  mkdirSync(join(ctx.procRoot, '10'));
  writeFileSync(join(ctx.procRoot, '10', 'cgroup'), '0::/imps/a\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.adopt('a', 10, { limit: null, weight: 100 }, 1024);

  expect(cgroups.probeOomKillSinceStart('a')).toBeFalse();
});

test('#setGuestMib raises memory.max for a hot-plug', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);
  cgroups.setGuestMib('a', 4096);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(4608 * 1024 * 1024),
  );
});

test('#setGuestMib lowers memory.max for an unplug', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);
  cgroups.setGuestMib('a', 4096);
  cgroups.setGuestMib('a', 1536);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(1792 * 1024 * 1024),
  );
});

test('#setup keeps a hot-plugged size across a sleep', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);
  cgroups.setGuestMib('a', 1536);
  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(1792 * 1024 * 1024),
  );
});

test('#setGuestMib makes no cgroup for an imp without one', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setGuestMib('b', 512);

  expect(existsSync(join(ctx.root, 'imps', 'b'))).toBeFalse();
});

test('#setup takes a size set before the cgroup was made', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setGuestMib('b', 512);
  cgroups.setup('b', { limit: null, weight: 100 }, 1024);

  expect(readFileSync(join(ctx.root, 'imps', 'b', 'memory.max'), 'utf8')).toBe(
    String(768 * 1024 * 1024),
  );
});

test('#remove forgets a hot-plugged size, so the next start gets its memory', async () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);
  cgroups.setGuestMib('a', 2048);

  await cgroups.remove('a');

  cgroups.setup('a', { limit: null, weight: 100 }, 1024);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'memory.max'), 'utf8')).toBe(
    String(1280 * 1024 * 1024),
  );
});

test('#setPoolMib caps the pool pages of a VM, and lifts the cap', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory hugetlb\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('dev', { limit: null, weight: 100 }, 256);

  const limit = join(ctx.root, 'imps', 'dev', 'hugetlb.2MB.max');

  cgroups.setPoolMib('dev', 384);

  const capped = readFileSync(limit, 'utf8');

  cgroups.setPoolMib('dev', null);

  expect({ capped, lifted: readFileSync(limit, 'utf8') }).toStrictEqual({
    capped: '402653184',
    lifted: 'max',
  });
});

test('#setup writes the pool cap that was set before the VM had a cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setPoolMib('dev', 256);
  cgroups.setup('dev', { limit: null, weight: 100 }, 256);

  expect(readFileSync(join(ctx.root, 'imps', 'dev', 'hugetlb.2MB.max'), 'utf8')).toBe('268435456');
});

test('#setPoolMib takes no cap on a host with no hugetlb controller', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu memory\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const isCapped = cgroups.setPoolMib('dev', 256);

  expect(isCapped).toBeFalse();
  expect(cgroups.isPoolCapEnforced).toBeFalse();
});

test('#setPoolMib takes no cap for a VM that runs outside its cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');
  mkdirSync(join(ctx.root, 'imps', 'dev', 'cpu.weight'), { recursive: true });

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });
  const cgroup = cgroups.setup('dev', { limit: null, weight: 100 }, 256);
  const isCapped = cgroups.setPoolMib('dev', 256);

  expect({ cgroup, isCapped }).toStrictEqual({ cgroup: null, isCapped: false });
});

test('#setup refuses to run a capped VM outside its cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');
  mkdirSync(join(ctx.root, 'imps', 'dev', 'cpu.weight'), { recursive: true });

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setPoolMib('dev', 256);

  expect(() => cgroups.setup('dev', { limit: null, weight: 100 }, 256)).toThrow();
});

test('#setup keeps the cap of a VM already in its cgroup when another setting cannot be written', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');
  mkdirSync(join(ctx.root, 'imps', 'dev', 'cpu.weight'), { recursive: true });
  writeFileSync(join(ctx.root, 'imps', 'dev', 'cgroup.procs'), '123\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setPoolMib('dev', 256);

  const cgroup = cgroups.setup('dev', { limit: null, weight: 100 }, 256);
  const isCapped = cgroups.setPoolMib('dev', 384);

  expect({ cgroup, isCapped }).toStrictEqual({ cgroup: null, isCapped: true });
});

test('#readPoolMib tells a VM outside its cgroup from one inside, after a setup that worked again', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');
  mkdirSync(join(ctx.root, 'imps', 'dev', 'cpu.weight'), { recursive: true });
  mkdirSync(join(ctx.procRoot, '10'));
  writeFileSync(join(ctx.procRoot, '10', 'cgroup'), '0::/other\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.setup('dev', { limit: null, weight: 100 }, 256);

  rmdirSync(join(ctx.root, 'imps', 'dev', 'cpu.weight'));
  writeFileSync(join(ctx.root, 'imps', 'dev', 'hugetlb.2MB.current'), '268435456\n');

  cgroups.setup('dev', { limit: null, weight: 100 }, 256);

  const outside = cgroups.readPoolMib('dev', 10);

  writeFileSync(join(ctx.procRoot, '10', 'cgroup'), '0::/imps/dev\n');

  expect({ outside, inside: cgroups.readPoolMib('dev', 10) }).toStrictEqual({
    outside: null,
    inside: 256,
  });
});

test('#adopt moves a VM that holds pool pages into its cgroup too, so its other limits hold', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps', 'cgroup.subtree_control'), 'cpu hugetlb\n');
  mkdirSync(join(ctx.procRoot, '10'));
  writeFileSync(join(ctx.procRoot, '10', 'cgroup'), '0::/init\n');
  writeFileSync(join(ctx.procRoot, '10', 'status'), 'HugetlbPages:\t  131072 kB\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.adopt('a', 10, { limit: 1, weight: 100 }, 512);

  expect(readFileSync(join(ctx.root, 'imps', 'a', 'cgroup.procs'), 'utf8')).toBe('10');
});

test('it reports a failure to restore the CPU quota after a snapshot', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps/cgroup.subtree_control'), 'cpu');

  const cgroups = createCpuCgroups({ root: ctx.root });
  const group = cgroups.setup('alder', { limit: 1, weight: 150 }, 512);

  invariant(group);

  group.liftLimit();

  const quota = join(ctx.root, 'imps/alder/cpu.max');

  rmSync(quota);
  mkdirSync(quota);

  expect(group.applyLimit).toThrow();
});

test('it reconciles a partial CPU update from the stored settings when it adopts the same cgroup', () => {
  const ctx = setupTest();

  writeFileSync(join(ctx.root, 'imps/cgroup.subtree_control'), 'cpu');
  mkdirSync(join(ctx.procRoot, '67'));
  writeFileSync(join(ctx.procRoot, '67/cgroup'), '0::/imps/cedar');

  const group = join(ctx.root, 'imps/cedar');

  mkdirSync(group);
  writeFileSync(join(group, 'cpu.weight'), '234');
  writeFileSync(join(group, 'cpu.max'), 'max 100000');
  writeFileSync(join(group, 'cgroup.procs'), '67\n');

  const cgroups = createCpuCgroups({ root: ctx.root, procRoot: ctx.procRoot });

  cgroups.adopt('cedar', 67, { limit: 0.7, weight: 100 }, 512);

  expect([
    readFileSync(join(group, 'cpu.weight'), 'utf8'),
    readFileSync(join(group, 'cpu.max'), 'utf8'),
  ]).toStrictEqual(['100', '70000 100000']);
});
