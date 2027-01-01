import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { readOpenOperations } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { buildStubVmm } from '@impz/testing/stand-in/vm/build-stub-vmm';
import type { StubVmRunner } from '@impz/testing/stand-in/vm/build-stub-vmm';
import { waitFor } from '@zgeoff/testing';
import { readDiskHeldArtifactIds } from '../../core/life/restore/read-disk-held-artifact-ids';
import { readImpByName } from '../../platform/db/list-imps';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { runKillTrial } from '../platform/run-kill-trial';
import type { WrapCall } from '../platform/run-kill-trial';
import { listGrants } from '../secrets/list-grants';
import { buildStubCpuCgroups } from '../vm/build-stub-cpu-cgroups';
import { readSleepFiles } from '../vm/read-sleep-files';

interface ForkKillTrial {
  // the source as the fork finds it
  readonly source: 'running' | 'stopped' | 'sleeping';
  readonly checkpoint?: string;

  // whether the fork takes the memory of its source too
  readonly memory?: boolean;

  // the point of the fork after which impd is killed, from 1
  readonly point: number;
}

// Forks a granted imp, kills impd after one commit, write, copy of a disk or call to a guest,
// starts it again and reads what is there once it has finished what was left. A transaction cut
// before its commit leaves what the point before it left.
export async function runForkKillTrial(trial: Readonly<ForkKillTrial>) {
  let points = 0;

  // A killed daemon never answers. Release the client's deadline timer once recovery ends.
  const controller = new AbortController();

  const cut = await runKillTrial({
    stopAt: (point) => {
      if (point.moment === 'after') {
        points += 1;

        return points === trial.point;
      }

      return false;
    },
    buildOptions: buildForkBoundaries,
    arrange: async (ctx) => {
      // an agent that can give its guest a new identity, which a fork with memory needs
      ctx.fake.agent.version = '0.22.0';

      await ctx.createTestImage('base');

      const dev = await createReadyImp(ctx.client, { name: 'dev' });

      await writeFile(ctx.storage.resolveImpPaths(dev.id).disk, 'written in dev');

      await ctx.client.secrets.add({ name: 'gh', kind: 'github', value: 'ghp_fixture' });
      await ctx.client.grants.add({ name: 'dev', secret: 'gh' });

      if (trial.checkpoint !== undefined) {
        await ctx.client.checkpoints.create({ name: 'dev', label: trial.checkpoint });
      }

      if (trial.source === 'stopped') {
        await ctx.client.imps.stop({ name: 'dev' });
      }

      if (trial.source === 'sleeping') {
        await ctx.client.imps.sleep({ name: 'dev' });
      }

      return {
        run: () =>
          ctx.client.imps.fork(
            {
              source: 'dev',
              name: 'copy',
              ...(trial.checkpoint !== undefined && { checkpoint: trial.checkpoint }),
              ...(trial.memory !== undefined && { memory: trial.memory }),
            },
            { signal: controller.signal },
          ),
        read: async () => {
          await waitFor(async () => {
            const open = await readOpenOperations(ctx.db);

            expectNone(open.map((operation) => operation.kind));
          });

          const source = await readImpByName(ctx.db, 'dev');
          const fork = await readImpByName(ctx.db, 'copy');

          const grants = fork === undefined ? [] : await listGrants(ctx, 'copy');

          const held = await ctx.impd.files.listFiles({ holder: ctx.impd.forkHold.holder });

          const vmID = source?.vmId ?? null;
          const pid = vmID === null ? null : ctx.fake.findPid(vmID);
          const isPaused = pid !== null && ctx.fake.readState(pid) === 'Paused';

          return {
            source: isPaused ? 'paused' : source?.state,
            sourceDisk:
              source === undefined
                ? null
                : await readFile(ctx.storage.resolveImpPaths(source.id).disk, 'utf8'),
            fork:
              fork === undefined
                ? null
                : {
                    state: fork.state,
                    disk: await readFile(ctx.storage.resolveImpPaths(fork.id).disk, 'utf8'),
                    grants: grants.map((grant) => grant.secret),
                    needed: await readDiskHeldArtifactIds(ctx.db, fork.id),
                    hasMemory: (await readSleepFiles(ctx, fork.id)) !== null,
                  },
            forkHolds: held.length,
          };
        },
      };
    },
  }).finally(() => {
    controller.abort();
  });

  return { killed: cut.killed, points, ...cut.result };
}

function buildForkBoundaries(resolveWrapCall: () => WrapCall): TestImpdOptions {
  const vmm = buildStubVmm();
  const startGeneration = vmm.startGeneration;

  vmm.startGeneration = () => wrapVmRunner(startGeneration(), resolveWrapCall());

  return {
    vmm,

    // a host whose guests can take the memory of another
    cgroups: buildStubCpuCgroups().cgroups,
    env: { IMP_JAILER: 'true', IMP_GUEST_NETNS: 'true' },
    createStorage: (dataDir) => {
      const wrapCall = resolveWrapCall();

      return createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: (from, to) => wrapCall('cloneFile', () => copyFile(from, to)),
      });
    },
    boundaries: {
      freezer: {
        freeze: () => resolveWrapCall()('freeze', () => Promise.resolve()),
        thaw: () => resolveWrapCall()('thaw', () => Promise.resolve()),
      },
    },
  };
}

function wrapVmRunner(runner: StubVmRunner, wrapCall: WrapCall): StubVmRunner {
  return {
    ...runner,
    launch: (...args) => wrapCall('launch', () => runner.launch(...args)),
    configureBoot: (...args) => wrapCall('configureBoot', () => runner.configureBoot(...args)),
    resume: (...args) => wrapCall('resume', () => runner.resume(...args)),
    waitForGuest: (...args) => wrapCall('waitForGuest', () => runner.waitForGuest(...args)),
    createMemoryFiles: (...args) =>
      wrapCall('createMemoryFiles', () => runner.createMemoryFiles(...args)),
    pause: (...args) => wrapCall('pause', () => runner.pause(...args)),
    writeMemory: (...args) => wrapCall('writeMemory', () => runner.writeMemory(...args)),
    finishMemory: (...args) => wrapCall('finishMemory', () => runner.finishMemory(...args)),
  };
}

function expectNone(open: readonly string[]): void {
  if (open.length > 0) {
    throw new Error(`impd still works on ${open.join(', ')}`);
  }
}
