import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { buildMockHostIdentity } from '../../../test-utils/vm/build-mock-host-identity';
import { createTemplateBuilder } from './create-template-builder';
import type { TemplateBuilderDeps } from './create-template-builder';
import type { TemplateBuildPlan } from './create-template-vm';

function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'template-builder-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const events: string[] = [];
  const builds: TemplateBuildPlan[] = [];
  const identity = buildMockHostIdentity({ systemDrivePath: '/data/system/drive.squashfs' });

  const deps: TemplateBuilderDeps = {
    dataDir,
    identity,
    firecrackerBin: 'firecracker',
    kernelPath: 'vmlinux',
    minGuestUptimeMs: 1500,
    createTemplateVm: (plan) => {
      events.push('vm');
      builds.push(plan);

      return Promise.resolve();
    },
    taps: {
      setupTap: (address, owner) => {
        events.push(`tap ${address.tap} of ${String(owner?.uid)}`);

        return Promise.resolve();
      },
      removeTap: () => Promise.resolve(),
      readMac: () => null,
    },
    jail: { uid: 899_999, gid: 899_999 },
    cgroups: {
      setup: (id, _cpu, memoryMib) => {
        events.push(`cgroup ${id} of ${String(memoryMib)} MiB`);

        return {
          procsPath: `/cg/${id}/cgroup.procs`,
          liftLimit: () => {},
          applyLimit: () => {},
          liftMemoryLimit: () => {},
        };
      },
      remove: (id) => {
        events.push(`remove cgroup ${id}`);

        return Promise.resolve();
      },
    },
    run: (argv) => {
      events.push(argv.join(' '));

      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    },
  };

  const work = join(dataDir, 'templates', '.build-a');
  const logs = captureImpdLogs();

  return {
    deps,
    logs,
    events,
    builds,
    placeholderPath: join(dataDir, 'templates', 'placeholder.ext4'),
    templatesDir: join(dataDir, 'templates'),
    work,
    plan: {
      vmID: 'v_fern',
      vcpus: 2,
      memoryMib: 512,
      pages: 'host',
      folder: join(work, 'snapshot'),
    },
  } as const;
}

test('it sets up the link and the cgroup before the VM, then clears them and digs holes in the memory file', async () => {
  const ctx = setupTest();

  await createTemplateBuilder(ctx.deps)(ctx.plan);

  expect(ctx.events).toStrictEqual([
    'tap imp-tpl of 899999',
    'cgroup tpl-build of 512 MiB',
    'vm',
    'remove cgroup tpl-build',
    `fallocate --dig-holes ${join(ctx.work, 'snapshot', 'mem')}`,
  ]);
});

test('it puts a time limit on digging holes', async () => {
  const ctx = setupTest();
  const signals: (AbortSignal | undefined)[] = [];

  const build = createTemplateBuilder({
    ...ctx.deps,
    run: (_argv, options) => {
      signals.push(options?.signal);

      return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
    },
  });

  await build(ctx.plan);

  expect(signals).toStrictEqual([expect.any(AbortSignal)]);
});

test('it boots a parked guest in the jail of the build, and writes into the folder it was given', async () => {
  const ctx = setupTest();

  await createTemplateBuilder(ctx.deps)(ctx.plan);

  expect(ctx.builds).toStrictEqual([
    {
      vmId: 'v_fern',
      firecrackerBin: 'firecracker',
      kernelPath: 'vmlinux',
      systemDrivePath: '/data/system/drive.squashfs',
      bootArgs: expect.stringMatching(/ imp\.template=1$/v),
      vcpus: 2,
      memoryMib: 512,
      hugePages: 'None',
      workDir: ctx.work,
      paths: expect.objectContaining({ runDir: join(ctx.work, 'run') }),
      placeholderPath: ctx.placeholderPath,
      tap: 'imp-tpl',
      netns: null,
      guestMac: '06:00:a9:fe:ff:fe',
      jailId: 'tpl-build',
      jail: { uid: 899_999, gid: 899_999 },
      cgroup: expect.objectContaining({ procsPath: '/cg/tpl-build/cgroup.procs' }),
      minGuestUptimeMs: 1500,
      snapshotDir: join(ctx.work, 'snapshot'),
      vmstate: join(ctx.work, 'snapshot', 'vmstate'),
      memFile: join(ctx.work, 'snapshot', 'mem'),
    },
  ]);
});

test('it gives a parked guest no address of an imp', async () => {
  const ctx = setupTest();

  await createTemplateBuilder(ctx.deps)(ctx.plan);

  const [plan] = ctx.builds;

  invariant(plan);

  expect(plan.bootArgs).not.toInclude('imp.ip');
});

test.each([
  { pages: 'host', hugePages: 'None' },
  { pages: 'huge', hugePages: '2M' },
  { pages: 'transparent', hugePages: 'Transparent' },
] as const)('it boots a guest on $pages pages with the $hugePages setting', async (row) => {
  const ctx = setupTest();

  await createTemplateBuilder(ctx.deps)({ ...ctx.plan, pages: row.pages });

  expect(ctx.builds.map((plan) => plan.hugePages)).toStrictEqual([row.hugePages]);
});

test('it keeps the placeholder disk that an earlier template recorded', async () => {
  const ctx = setupTest();
  const build = createTemplateBuilder(ctx.deps);

  await build(ctx.plan);

  const before = statSync(ctx.placeholderPath);

  await build({ ...ctx.plan, folder: join(ctx.templatesDir, '.build-b', 'snapshot') });

  const after = statSync(ctx.placeholderPath);

  expect({ size: after.size, ino: after.ino }).toStrictEqual({ size: 1024 ** 2, ino: before.ino });
});

test('it replaces an empty placeholder disk that a crash left', async () => {
  const ctx = setupTest();

  mkdirSync(ctx.templatesDir, { recursive: true });
  writeFileSync(ctx.placeholderPath, '');

  await createTemplateBuilder(ctx.deps)(ctx.plan);

  expect(statSync(ctx.placeholderPath).size).toBe(1024 ** 2);
});

test('it refuses a jailed build without its cgroup before any VM starts', async () => {
  const ctx = setupTest();

  const build = createTemplateBuilder({
    ...ctx.deps,
    cgroups: { ...ctx.deps.cgroups, setup: () => null },
  });

  await expect(build(ctx.plan)).rejects.toThrowWithMessage(
    Error,
    'a jailed template build needs its own cgroup, and it has none',
  );

  expect(ctx.builds).toStrictEqual([]);
});

test.each([
  { name: 'has no cgroup for a jailed build', setup: () => null },
  {
    name: 'fails to set up its cgroup',
    setup: () => {
      throw new Error('no cgroup');
    },
  },
])('it removes the namespace of a build that $name', async (row) => {
  const ctx = setupTest();
  const removed: string[] = [];

  const build = createTemplateBuilder({
    ...ctx.deps,
    cgroups: { ...ctx.deps.cgroups, setup: row.setup },
    netns: {
      instance: 'dev',
      devices: {
        setupNamespace: () => Promise.resolve(),
        setupStandalone: () => Promise.resolve(),
        removeNamespace: (netns) => {
          removed.push(netns);

          return Promise.resolve();
        },
        probeNamespace: () => Promise.resolve(true),
        writeRuleset: () => Promise.resolve(),
      },
    },
  });

  await expect(build(ctx.plan)).rejects.toThrow('cgroup');

  expect(removed).toStrictEqual(['imp-dev-tpl']);
});

test('it fails with the error of the VM when the cgroup will not go either, and logs the cgroup', async () => {
  const ctx = setupTest();

  const build = createTemplateBuilder({
    ...ctx.deps,
    createTemplateVm: () => Promise.reject(new Error('no agent')),
    cgroups: { ...ctx.deps.cgroups, remove: () => Promise.reject(new Error('cgroup is busy')) },
  });

  await expect(build(ctx.plan)).rejects.toThrowWithMessage(Error, 'no agent');

  expect(ctx.logs.join('\n')).toInclude('cgroup tpl-build: cgroup is busy');
});
