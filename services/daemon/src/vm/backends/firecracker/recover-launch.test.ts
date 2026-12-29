import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { VmSurvivedError } from '../../imps-contract/vm-survived-error';
import { createGroupIndex } from './create-group-index';
import { createGroupLaunch } from './create-group-launch';
import { recoverLaunch } from './recover-launch';
import type { LaunchPlan } from './types';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-launch-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const paths = buildTestVmPaths(directory, 'reed');
  const procRoot = join(directory, 'proc');
  const processDir = join(procRoot, '42');

  mkdirSync(paths.runDir, { recursive: true });
  mkdirSync(processDir, { recursive: true });

  const groups = createGroupIndex(directory);

  const launch = createGroupLaunch(groups, paths, {
    vmId: 'v_reed',
    jailUid: null,
    isJailed: false,
  });

  const plan: LaunchPlan = {
    vmId: 'v_reed',
    firecrackerBin: 'firecracker',
    paths,
    cgroup: null,
    jail: null,
    readOnlyFiles: [],
    hasPageHandler: false,
    purpose: 'boot',
  };

  const cmdline = join(processDir, 'cmdline');

  return { cmdline, launch, paths, plan, processDir, procRoot };
}

test('it recovers the PID from an interrupted launch after its command line becomes readable', async () => {
  const ctx = setupTest();

  ctx.launch.begin();

  writeFileSync(ctx.paths.pidFile, '42\n');
  writeFileSync(join(ctx.processDir, 'stat'), `42 (firecracker) S 1 ${'0 '.repeat(17)}5150 0`);
  writeFileSync(join(ctx.processDir, 'cgroup'), '0::/imps/reed\n');
  writeFileSync(ctx.cmdline, '');

  const server = Bun.serve({ unix: ctx.paths.apiSocket, fetch: () => new Response() });

  onTestFinished(() => server.stop(true));

  let nowMs = 0;

  const result = await recoverLaunch(ctx.plan, ctx.procRoot, {
    now: () => nowMs,
    sleep: (delayMs) => {
      nowMs += delayMs;

      writeFileSync(ctx.cmdline, `firecracker\0--api-sock\0${ctx.paths.apiSocket}\0`);

      return Promise.resolve();
    },
  });

  expect(result).toStrictEqual({ pid: 42, launchedAtMs: undefined });
});

test('it refuses a different launch while the previous launch PID is alive without a command line', async () => {
  const ctx = setupTest();

  ctx.launch.begin();

  writeFileSync(ctx.paths.pidFile, '42\n');
  writeFileSync(join(ctx.processDir, 'stat'), `42 (firecracker) S 1 ${'0 '.repeat(17)}5150 0`);
  writeFileSync(ctx.cmdline, '');

  await expect(
    recoverLaunch({ ...ctx.plan, vmId: 'v_other' }, ctx.procRoot, {
      now: () => 0,
      sleep: () => Promise.resolve(),
    }),
  ).rejects.toThrow(VmSurvivedError);
});

test('it releases an interrupted launch whose PID is a zombie', async () => {
  const ctx = setupTest();

  ctx.launch.begin();

  writeFileSync(ctx.paths.pidFile, '42\n');
  writeFileSync(join(ctx.processDir, 'stat'), `42 (firecracker) Z 1 ${'0 '.repeat(17)}5150 0`);
  writeFileSync(ctx.cmdline, '');

  const result = await recoverLaunch({ ...ctx.plan, vmId: 'v_other' }, ctx.procRoot, {
    now: () => 0,
    sleep: () => Promise.resolve(),
  });

  expect(result).toBeNull();
});

test.each(['v_reed', 'v_other'])(
  'it lets %s launch when an interrupted launch PID now names an unrelated process',
  async (vmId) => {
    const ctx = setupTest();

    ctx.launch.begin();

    writeFileSync(ctx.paths.pidFile, '42\n');
    writeFileSync(join(ctx.processDir, 'stat'), `42 (sleep) S 1 ${'0 '.repeat(17)}5150 0`);
    writeFileSync(ctx.cmdline, 'sleep\0infinity\0');

    let nowMs = 0;

    const result = await recoverLaunch({ ...ctx.plan, vmId }, ctx.procRoot, {
      now: () => nowMs,
      sleep: (delayMs) => {
        nowMs += delayMs;

        return Promise.resolve();
      },
    });

    expect(result).toBeNull();
  },
);
