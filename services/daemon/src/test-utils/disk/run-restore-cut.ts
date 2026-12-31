import { appendFileSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readImpById } from '../../platform/db/list-imps';
import { writeToDisk } from '../../platform/process/write-file-durably';
import { buildImpVmPaths } from '../../vm/storage/vm-paths';
import { buildKillPoints } from '../platform/build-kill-points';
import { seedLegacyZfsImage } from '../vm/seed-legacy-zfs-image';
import { buildRestoreVmm } from './build-restore-vmm';
import { createFixtureStorage } from './create-fixture-storage';
import { createPoolRunner } from './create-pool-runner';
import { ResourceSchema, RestoreSeed } from './types';

const resource = ResourceSchema.parse(JSON.parse(process.argv[2] ?? ''));
const [cut, variant] = process.argv.slice(3);
const fails = process.argv[6] === 'fail';
const recovery = process.argv[5] === 'recover';
const trace: string[] = [];

function visit(point: string) {
  trace.push(point);

  if (point === cut) {
    writeFileSync(join(resource.directory, 'cut'), JSON.stringify(trace));

    process.kill(process.pid, 'SIGKILL');
  }
}

let commits = 0;
let snapshot: string | undefined;
let clearing = false;

const points = buildKillPoints((point, writes) => {
  // A start drops the captures of cut forks while the restore goes on beside it, so that commit has
  // no fixed place among those of the restore.
  if (writes.length > 0 && writes.every((query) => query.parameters.includes('forks:pending'))) {
    return false;
  }

  if (point.kind === 'driver' && point.method === 'probeVm' && commits === 0) {
    visit(`${point.moment} preflight`);

    return false;
  }

  if (point.kind === 'driver') {
    visit(`${point.moment} ${point.method}`);
  } else if (point.moment === 'after') {
    visit(`commit ${String(++commits)}`);
  } else if (clearing) {
    invariant(
      snapshot !== undefined && !existsSync(snapshot),
      'the restore left its old memory on disk',
    );

    clearing = false;

    visit('after clearMemory');
  } else if (commits === 0) {
    visit('before queue');
  }

  return false;
});

const command = resource.kind === 'stub-zfs' ? createPoolRunner(resource) : runCommand;
let workID: string | undefined;

const storage = createFixtureStorage(
  resource,
  async (args, options) => {
    const result = await command(args, options);

    if (
      workID !== undefined &&
      args[1] === 'rename' &&
      args.at(-1) === `${resource.root}/staging/old-${workID}` &&
      result.exitCode === 0
    ) {
      visit('retired');
    }

    return result;
  },
  undefined,
  (paths) => {
    writeToDisk(paths);

    if (
      workID !== undefined &&
      paths.includes(join(resource.dataDir, 'staging', `old-${workID}`))
    ) {
      visit('retired');
    }
  },
);

let armed = recovery;

const vmm = buildRestoreVmm(points.wrapCall, (id) => {
  if (armed) {
    appendFileSync(join(resource.directory, 'launches'), `${id}\n`);
  }
});

vmm.setPace((step) => {
  if (armed) {
    visit(step);
  }

  return Promise.resolve();
});

if (recovery) {
  if (process.argv[7] === 'survivor') {
    const data = readFileSync(join(resource.directory, 'seed'), 'utf8');
    const seed = RestoreSeed.parse(JSON.parse(data));

    invariant(seed.vmId !== null);

    vmm.spawnOrphan({
      paths: buildImpVmPaths(storage.resolveImpPaths(seed.imp)),
      vmId: seed.vmId,
      ...(seed.attachment !== undefined && { attachment: seed.attachment }),
    });
  }

  if (fails) {
    vmm.queue('boot', 'fail');
  }

  points.arm();
}

const ready = Promise.withResolvers<void>();

const harness = await startTestImpd(new AsyncDisposableStack(), {
  vmm,
  dataDir: resource.dataDir,
  boundaries: {
    startParts: [
      {
        name: 'trial',
        hooks: {
          beforeStart: async () => {
            await ready.promise;

            return null;
          },
        },
      },
    ],
  },
  openDatabase: (now) => openSharedDatabase(join(resource.directory, 'daemon.sqlite'), now),
  wrapDatabase: points.wrapDatabase,
  createStorage: () => ({
    ...storage,
    stageDisk: (work, files) =>
      points.wrapCall('stageDisk', async () => {
        await ready.promise;

        const mark = await storage.stageDisk(work, files);

        if (variant === 'stage-failure') {
          throw new Error('copy interrupted');
        }

        return mark;
      }),
    swapDisk: (id, work, mark) =>
      points.wrapCall('swapDisk', async () => {
        await ready.promise;

        if (variant === 'lost' || variant === 'running-loss') {
          await storage.dropStage(work);
        }

        workID = work;

        const swapped = await storage.swapDisk(id, work, mark);

        if (swapped.kind === 'swapped') {
          snapshot = storage.resolveImpPaths(id).snapshotDir;
        }

        return swapped;
      }),
    dropStage: (work) => {
      // The two cleanups start together. Plant a file before either starts and require the
      // directory to be gone before their transaction commits.
      if (snapshot !== undefined) {
        mkdirSync(snapshot, { recursive: true });
        writeFileSync(join(snapshot, 'previous'), 'old');

        clearing = true;

        visit('before clearMemory');
      }

      return points.wrapCall('dropStage', () => {
        if (cut === 'memory removed before dropStage') {
          const directory = snapshot;

          invariant(directory !== undefined && existsSync(join(directory, 'previous')));

          return new Promise<never>((_resolve, reject) => {
            const watcher = watch(dirname(directory), () => {
              if (!existsSync(directory)) {
                visit('memory removed before dropStage');
              }
            });

            watcher.on('error', reject);
          });
        }

        return storage.dropStage(work);
      });
    },
  }),
});

const vms = harness.vms;
const stop = vms.stopVm;
const boot = harness.boots.bootVM;
const probe = vms.probeVm;
const used = harness.impd.disk.isMemoryUsed;
const mark = harness.impd.disk.markMemoryUsed;
const clear = harness.impd.disk.clearMemoryMark;

Object.assign(vms, {
  probeVm: (...args: Parameters<typeof probe>) => points.wrapCall('probeVm', () => probe(...args)),
  stopVm: (...args: Parameters<typeof stop>) => points.wrapCall('stopVm', () => stop(...args)),
});

Object.assign(harness.boots, {
  bootVM: (...args: Parameters<typeof boot>) => points.wrapCall('bootVM', () => boot(...args)),
});

Object.assign(harness.impd.disk, {
  isMemoryUsed: (...args: Parameters<typeof used>) =>
    points.wrapCall('isMemoryUsed', () => used(...args)),
  clearMemoryMark: (...args: Parameters<typeof clear>) =>
    points.wrapCall('clearMemoryMark', () => clear(...args)),
  markMemoryUsed: (...args: Parameters<typeof mark>) =>
    points.wrapCall('markMemoryUsed', () => mark(...args)),
});

ready.resolve();

if (recovery) {
  await harness.imps.withImp({ kind: 'name', name: 'pond' }, () => Promise.resolve());
} else {
  const image = async () => {
    await harness.createTestImage('ash');
  };

  if (resource.root === null) {
    await image();
  } else {
    await seedLegacyZfsImage(
      { root: resource.root, dataDir: resource.dataDir, run: command },
      'sha256:ash',
      image,
    );
  }

  const target = { kind: 'name', name: 'pond' } as const;
  const pending = variant === 'fail' || variant === 'reset' || variant === 'confirmed';

  const imp = await harness.imps.createImp({
    name: target.name,
    image: 'ash',
    start: !pending,
    isIdentityResetPending: pending,
  });

  const disk = storage.resolveImpPaths(imp.id).disk;

  await Bun.write(disk, 'springtime');

  const checkpoint = await harness.client.checkpoints.create({ name: target.name, label: 'saved' });

  if (pending) {
    await harness.imps.startImp(target);
  }

  await Bun.write(disk, 'winter');

  if (variant === 'sleep' || variant === 'lost' || variant === 'cancel-sleep') {
    await harness.imps.sleepImp(target);
  }

  if (variant === 'stop' || variant === 'cancel-stop') {
    await harness.client.imps.stop({ name: target.name });
  }

  const original = await readImpById(harness.db, imp.id);

  const vmId = original?.vmId ?? null;

  writeFileSync(
    join(resource.directory, 'seed'),
    JSON.stringify({
      imp: imp.id,
      checkpoint: checkpoint.id,
      vmId,
      attachment: vmId === null ? undefined : vmm.attachments.get(vmId),
    }),
  );

  if (fails) {
    harness.fake.queue('boot', 'fail');
  }

  armed = true;

  points.arm();

  await harness.client.checkpoints.restore({ name: target.name, checkpoint: 'saved' });
}

throw new Error(`missed ${String(cut)} in ${trace.join(', ')}`);
