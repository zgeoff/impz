import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { toTagged } from '@zgeoff/std';
import type { WorkID } from '../../core/drivers/disk/types';
import type { FilesID, ImpID } from '../../core/tables/types';
import { writeToDisk } from '../../platform/process/write-file-durably';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildStubFiemap } from '../../test-utils/vm/build-stub-fiemap';
import { seedLegacyCheckpointFiles } from '../../test-utils/vm/seed-legacy-checkpoint-files';
import { seedLegacyImageFiles } from '../../test-utils/vm/seed-legacy-image-files';
import { buildArtifactsDir, buildImpPaths, buildTemplatesDir } from './build-imp-paths';
import { buildLegacySleepKey } from './build-legacy-sleep-key';
import { buildSleepStageKey } from './build-sleep-stage-key';
import { createXfsBackend } from './create-xfs-backend';
import { readExtents } from './read-extents';
import { buildVmPaths } from './vm-paths';

async function setupTest(
  options: Readonly<{
    parentDir?: string;
    reserveFileBytes?: number;
    readFileExtents?: typeof readExtents;
    now?: () => number;
  }> = {},
) {
  // what each flush to the disk found in place when it ran
  const flushes: { path: string; isPresent: boolean }[] = [];

  const dataDir = await mkdtemp(join(options.parentDir ?? tmpdir(), 'impd-xfs-test-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const logs = captureImpdLogs();

  const backend = createXfsBackend({
    run: runCommand,
    dataDir,
    now: options.now ?? Date.now,

    // written byte by byte, because a temp dir's filesystem may reflink a copy and share extents
    cloneFile: (source, target) => {
      writeFileSync(target, readFileSync(source));

      return Promise.resolve();
    },
    reserveFileBytes: options.reserveFileBytes ?? 0,
    readFileExtents: options.readFileExtents ?? readExtents,
    writeToDisk: (paths) => {
      for (const path of paths) {
        flushes.push({ path, isPresent: existsSync(path) });
      }

      writeToDisk(paths);
    },
  });

  return { dataDir, logs, backend, flushes };
}

test('#start removes a legacy disk clone and leaves the live disk and open stage intact', async () => {
  const ctx = await setupTest();

  const disk = ctx.backend.resolveImpPaths('fir').disk;
  const old = `${disk}.new`;
  const stage = join(ctx.dataDir, 'staging', 'op-work', 'disk.ext4');

  await Bun.write(disk, 'live');
  await Bun.write(old, 'legacy');
  await Bun.write(stage, 'open');

  await ctx.backend.start({
    impIds: new Set(['fir']),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(['work']),
    templateKeys: new Set(),
  });

  expect(existsSync(old)).toBeFalse();
  expect(readFileSync(disk, 'utf8')).toBe('live');
  expect(readFileSync(stage, 'utf8')).toBe('open');
});

test('#start removes image builds a crash cut short', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.dataDir, 'images', '.new-crashed'), { recursive: true });
  mkdirSync(join(ctx.dataDir, 'images', 'abc'), { recursive: true });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(['sha256:abc']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(readdirSync(join(ctx.dataDir, 'images'))).toStrictEqual(['abc']);
});

test('#start keeps every imp and image a lost database leaves', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');
  seedLegacyImageFiles(ctx.dataDir, 'sha256:old');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:old' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-2');
  mkdirSync(dirname(ctx.backend.resolveImpPaths('a').memFile), { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('a').memFile, 'memory');
  mkdirSync(join(ctx.dataDir, 'images', 'half'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'images', 'half', 'config.json'), '{}');
  mkdirSync(ctx.backend.resolveImpPaths('sleeper').snapshotDir, { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'vmstate');

  mkdirSync(buildVmPaths(ctx.backend.resolveImpPaths('done').directory).runDir, {
    recursive: true,
  });

  mkdirSync(join(ctx.dataDir, 'images', 'empty'), { recursive: true });

  const before = readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted()).toStrictEqual(
    before.filter((path) => !/^(?:imps\/done|images\/empty)(?:\/|$)/u.test(path)),
  );

  expect(readFileSync(ctx.backend.resolveImpPaths('a').memFile, 'utf8')).toBe('memory');
  expect(readFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'utf8')).toBe('vmstate');
});

test('#start logs each orphan it keeps and each leftover it removes', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');
  seedLegacyImageFiles(ctx.dataDir, 'sha256:old');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:old' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-2');
  mkdirSync(join(ctx.dataDir, 'images', 'half'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'images', 'half', 'config.json'), '{}');
  mkdirSync(ctx.backend.resolveImpPaths('sleeper').snapshotDir, { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'vmstate');

  mkdirSync(buildVmPaths(ctx.backend.resolveImpPaths('done').directory).runDir, {
    recursive: true,
  });

  mkdirSync(join(ctx.dataDir, 'images', 'empty'), { recursive: true });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.logs).toIncludeAllMembers([
    'INFO impd.storage removed image empty',
    'INFO impd.storage removed imp done',
  ]);

  expect(
    ctx.logs
      .filter((line) => line.startsWith('INFO impd.storage kept orphan '))
      .map((line) => line.split(' (')[0]),
  ).toIncludeSameMembers([
    'INFO impd.storage kept orphan image abc',
    'INFO impd.storage kept orphan image half',
    'INFO impd.storage kept orphan image old',
    'INFO impd.storage kept orphan imp a',
    'INFO impd.storage kept orphan imp b',
    'INFO impd.storage kept orphan imp sleeper',
  ]);

  expect(ctx.logs).toSatisfyAny((line: string) =>
    /^INFO impd\.storage kept orphan imp a \(.+\/imps\/a\): \d+\.\d MiB, created \d{4}-\d\d-\d\dT.+Z, snapshots: cp-1, cp-2$/u.test(
      line,
    ),
  );

  expect(ctx.logs.at(-1)).toInclude('kept 6 orphans the database does not name');
});

test('#dropUnnamed removes what is provably nothing and keeps each orphan with its size and age', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');
  seedLegacyImageFiles(ctx.dataDir, 'sha256:old');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:old' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-2');
  mkdirSync(join(ctx.dataDir, 'images', 'half'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'images', 'half', 'config.json'), '{}');
  mkdirSync(ctx.backend.resolveImpPaths('sleeper').snapshotDir, { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'vmstate');

  mkdirSync(buildVmPaths(ctx.backend.resolveImpPaths('done').directory).runDir, {
    recursive: true,
  });

  mkdirSync(join(ctx.dataDir, 'images', 'empty'), { recursive: true });

  const before = readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted();

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect(swept).toStrictEqual({
    dropped: [
      { kind: 'image', id: 'empty' },
      { kind: 'imp', id: 'done' },
    ],
    kept: [
      {
        kind: 'image',
        id: 'abc',
        location: join(ctx.dataDir, 'images', 'abc'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
      {
        kind: 'image',
        id: 'half',
        location: join(ctx.dataDir, 'images', 'half'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
      {
        kind: 'image',
        id: 'old',
        location: join(ctx.dataDir, 'images', 'old'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
      {
        kind: 'imp',
        id: 'a',
        location: join(ctx.dataDir, 'imps', 'a'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: ['cp-1', 'cp-2'],
      },
      {
        kind: 'imp',
        id: 'b',
        location: join(ctx.dataDir, 'imps', 'b'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
      {
        kind: 'imp',
        id: 'sleeper',
        location: join(ctx.dataDir, 'imps', 'sleeper'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
    ],
  });

  expect(readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted()).toStrictEqual(
    before.filter((path) => !/^(?:imps\/done|images\/empty)(?:\/|$)/u.test(path)),
  );
});

test('#dropUnnamed runs beforeDrop after listing, and removes nothing when it refuses', async () => {
  const ctx = await setupTest();

  const empty = join(ctx.dataDir, 'images', 'empty');

  mkdirSync(empty, { recursive: true });

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  // a folder that appears while the check runs is in the sweep's listing only if it listed after
  const refused = ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: false,
    beforeDrop: () => Promise.reject(new Error('credential gone')),
  });

  await expect(refused).rejects.toThrow('credential gone');

  expect(existsSync(empty)).toBe(true);
});

test('#dropUnnamed lists before it runs beforeDrop, so a folder made during the check stays', async () => {
  const ctx = await setupTest();

  const empty = join(ctx.dataDir, 'images', 'empty');
  const late = join(ctx.dataDir, 'images', 'late');

  mkdirSync(empty, { recursive: true });

  await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    {
      isDryRun: false,
      isOrphans: false,
      beforeDrop: () => {
        mkdirSync(late, { recursive: true });

        return Promise.resolve();
      },
    },
  );

  expect([existsSync(empty), existsSync(late)]).toStrictEqual([false, true]);
});

test('#dropUnnamed keeps the files of work that starts after its list, when it takes orphans', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.dataDir, 'imps', 'lost'), { recursive: true });

  const swept = await ctx.backend.dropUnnamed(
    async () => {
      await ctx.backend.writeArtifactTree('new-late', () => Promise.resolve());
      await ctx.backend.createImpDisk('late', { kind: 'empty' });

      return {
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      };
    },
    { isDryRun: false, isOrphans: true },
  );

  expect({
    swept,
    imps: readdirSync(join(ctx.dataDir, 'imps')),
    artifacts: readdirSync(buildArtifactsDir(ctx.dataDir)),
  }).toStrictEqual({
    swept: { dropped: [{ kind: 'imp', id: 'lost' }], kept: [] },
    imps: ['late'],
    artifacts: ['new-late'],
  });
});

test('#dropUnnamed removes the disk that a restore staged once its work ended, and keeps one of open work', async () => {
  const ctx = await setupTest();

  const running = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const ended = join(ctx.dataDir, 'staging', 'op-01a23d77-ae04-73ab-9ed9-a7fc5be64efa');
  const open = join(ctx.dataDir, 'staging', `op-${running}`);

  await Bun.write(join(ended, 'disk.ext4'), 'ended');
  await Bun.write(join(open, 'disk.ext4'), 'open');

  await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([running]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect([existsSync(ended), existsSync(open)]).toStrictEqual([false, true]);
});

test('#dropUnnamed removes the stage of a sleep whose operation ended and keeps one that runs', async () => {
  const ctx = await setupTest();

  const ended = '01a23d77-ae04-73ab-9ed9-a7fc5be64efa';
  const running = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';

  const endedStage = await ctx.backend.openStage(buildSleepStageKey('imp-a', ended));
  const runningStage = await ctx.backend.openStage(buildSleepStageKey('imp-a', running));

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['imp-a']),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([running]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect({
    dropped: swept.dropped,
    isEndedKept: existsSync(endedStage),
    isRunningKept: existsSync(runningStage),
  }).toStrictEqual({
    dropped: [{ kind: 'artifact', id: `imp-a/new-${ended}` }],
    isEndedKept: false,
    isRunningKept: true,
  });
});

test('#dropUnnamed lists each orphan as dropped in a dry run with orphans, and removes nothing', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');
  seedLegacyImageFiles(ctx.dataDir, 'sha256:old');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:old' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  mkdirSync(join(ctx.dataDir, 'images', 'half'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'images', 'half', 'config.json'), '{}');
  mkdirSync(ctx.backend.resolveImpPaths('sleeper').snapshotDir, { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'vmstate');

  const before = readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted();

  const listed = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: true, isOrphans: true },
  );

  expect(listed).toStrictEqual({
    dropped: [
      { kind: 'image', id: 'abc' },
      { kind: 'image', id: 'half' },
      { kind: 'image', id: 'old' },
      { kind: 'imp', id: 'a' },
      { kind: 'imp', id: 'b' },
      { kind: 'imp', id: 'sleeper' },
    ],
    kept: [],
  });

  expect(readdirSync(ctx.dataDir, { recursive: true, encoding: 'utf8' }).toSorted()).toStrictEqual(
    before,
  );
});

test('#dropUnnamed removes each orphan when asked for orphans', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  mkdirSync(join(ctx.dataDir, 'images', 'half'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'images', 'half', 'config.json'), '{}');
  mkdirSync(ctx.backend.resolveImpPaths('sleeper').snapshotDir, { recursive: true });
  writeFileSync(ctx.backend.resolveImpPaths('sleeper').vmstate, 'vmstate');

  const removed = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  expect(removed).toStrictEqual({
    dropped: [
      { kind: 'image', id: 'abc' },
      { kind: 'image', id: 'half' },
      { kind: 'imp', id: 'a' },
      { kind: 'imp', id: 'sleeper' },
    ],
    kept: [],
  });

  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([]);
  expect(readdirSync(join(ctx.dataDir, 'images'))).toStrictEqual([]);
});

test('#dropUnnamed keeps the checkpoints and imps an older database does not name', async () => {
  const ctx = await setupTest();

  for (const digest of ['sha256:abc', 'sha256:old']) {
    seedLegacyImageFiles(ctx.dataDir, digest);
  }

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('gone', { kind: 'artifact', key: 'sha256:abc' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-new');
  seedLegacyCheckpointFiles(ctx.backend, 'gone', 'cp-gone');

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-1']),
        imageDigests: new Set(['sha256:abc']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect(swept.dropped).toStrictEqual([]);

  expect(swept.kept.map((orphan) => `${orphan.kind} ${orphan.id}`)).toStrictEqual([
    'image old',
    'imp gone',
    'checkpoint cp-new',
  ]);

  expect(readdirSync(join(ctx.dataDir, 'imps'))).toIncludeSameMembers(['a', 'gone']);

  expect(readdirSync(ctx.backend.resolveImpPaths('a').checkpointsDir)).toIncludeSameMembers([
    'cp-1',
    'cp-new',
  ]);
});

test('#dropUnnamed removes what an older database does not name when asked for orphans, and never an image build in flight', async () => {
  const ctx = await setupTest();

  for (const digest of ['sha256:abc', 'sha256:old']) {
    seedLegacyImageFiles(ctx.dataDir, digest);
  }

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('gone', { kind: 'artifact', key: 'sha256:abc' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-new');
  mkdirSync(join(ctx.dataDir, 'images', '.build-now'), { recursive: true });

  const removed = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-1']),
        imageDigests: new Set(['sha256:abc']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  expect(removed.dropped).toStrictEqual([
    { kind: 'image', id: 'old' },
    { kind: 'imp', id: 'gone' },
    { kind: 'checkpoint', id: 'cp-new' },
  ]);

  expect(readdirSync(join(ctx.dataDir, 'images'))).toIncludeSameMembers(['.build-now', 'abc']);
  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual(['a']);
  expect(readdirSync(ctx.backend.resolveImpPaths('a').checkpointsDir)).toStrictEqual(['cp-1']);
});

test('#createImpDisk makes an empty disk a zero-length file', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('b', { kind: 'empty' });

  expect(statSync(ctx.backend.resolveImpPaths('b').disk).size).toBe(0);
});

test('#createImpDisk clones the disk of another imp', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'disk of a');

  await ctx.backend.createImpDisk('fork', { kind: 'imp', impId: 'a' });

  expect(readFileSync(ctx.backend.resolveImpPaths('fork').disk, 'utf8')).toBe('disk of a');
});

test('#createImpDisk clones a checkpoint of another imp', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'at cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'since cp-1');

  await ctx.backend.createImpDisk('fork', { kind: 'artifact', key: 'a/cp-1' });

  expect(readFileSync(ctx.backend.resolveImpPaths('fork').disk, 'utf8')).toBe('at cp-1');
});

test('#removeImpDisk removes the disk and its checkpoints', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-1', key: 'a/cp-1', isPinned: false }]);

  expect(existsSync(ctx.backend.resolveImpPaths('a').disk)).toBeFalse();
  expect(existsSync(ctx.backend.resolveImpPaths('a').checkpointsDir)).toBeFalse();
});

test('#swapDisk installs the checkpoint only after staging', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'at cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'since cp-1');

  const work = toTagged<WorkID>(Bun.randomUUIDv7());

  const mark = await ctx.backend.stageDisk(work, toTagged<FilesID>('a/cp-1'));

  const before = readFileSync(ctx.backend.resolveImpPaths('a').disk, 'utf8');

  const result = await ctx.backend.swapDisk(toTagged<ImpID>('a'), work, mark);

  await ctx.backend.dropStage(work);

  expect(before).toBe('since cp-1');
  expect(result.kind).toBe('swapped');
  expect(readFileSync(ctx.backend.resolveImpPaths('a').disk, 'utf8')).toBe('at cp-1');
  expect(existsSync(join(ctx.dataDir, 'staging', `op-${work}`))).toBeFalse();
});

test('#dropStage keeps the disk when halt fails', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'at cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'since cp-1');

  const work = toTagged<WorkID>(Bun.randomUUIDv7());

  await ctx.backend.stageDisk(work, toTagged<FilesID>('a/cp-1'));
  await ctx.backend.dropStage(work);

  expect(readFileSync(ctx.backend.resolveImpPaths('a').disk, 'utf8')).toBe('since cp-1');
  expect(existsSync(join(ctx.dataDir, 'staging', `op-${work}`))).toBeFalse();
});

test('#openMoveSource names the files of the checkpoints a move sends, in the order asked', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-2');

  const source = await ctx.backend.openMoveSource([
    { id: 'cp-1', key: 'a/cp-1' },
    { id: 'cp-2', key: 'a/cp-2' },
  ]);

  expect(source).toStrictEqual({
    checkpointPaths: [
      join(ctx.dataDir, 'imps', 'a', 'checkpoints', 'cp-1', 'disk.ext4'),
      join(ctx.dataDir, 'imps', 'a', 'checkpoints', 'cp-2', 'disk.ext4'),
    ],
    close: expect.toBeFunction(),
  });
});

test('#openBackupTree links the captured disk, checkpoints and images it names', async () => {
  const ctx = await setupTest();

  const tree = join(ctx.dataDir, 'backup', 'tree');

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc', { 'rootfs.ext4': 'rootfs', 'config.json': '{}' });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  await ctx.backend.captureArtifactDisk('backup-a', 'a');

  mkdirSync(join(tree, 'imps', 'destroyed', 'disk'), { recursive: true });

  const opened = await ctx.backend.openBackupTree({
    imps: [
      {
        impId: 'a',
        key: 'backup-a',
        checkpoints: [
          { id: 'cp-1', key: 'a/cp-1' },
          { id: 'cp-deleted', key: 'a/cp-deleted' },
        ],
      },
      { impId: 'never-copied', key: 'absent', checkpoints: [] },
    ],
    images: [
      { digest: 'sha256:abc', key: 'sha256:abc' },
      { digest: 'sha256:removed', key: 'sha256:removed' },
    ],
  });

  expect(opened.impIds).toStrictEqual(new Set(['a']));
  expect(opened.checkpointIds).toStrictEqual(new Set(['cp-1']));
  expect(opened.imageDigests).toStrictEqual(new Set(['sha256:abc']));
  expect(readdirSync(join(tree, 'imps'))).toStrictEqual(['a']);
  expect(readFileSync(join(tree, 'images', 'abc', 'rootfs.ext4'), 'utf8')).toBe('rootfs');
  expect(existsSync(join(tree, 'imps', 'a', 'checkpoints', 'cp-1', 'rootfs.ext4'))).toBeTrue();
});

test('#openBackupTree uses the captured inode again and removes the archive links at close', async () => {
  const ctx = await setupTest();

  const tree = join(ctx.dataDir, 'backup', 'tree');
  const checkpoint = join(tree, 'imps', 'a', 'checkpoints', 'cp-1', 'rootfs.ext4');

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc', { 'rootfs.ext4': 'rootfs', 'config.json': '{}' });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  await ctx.backend.captureArtifactDisk('backup-a', 'a');

  const earlier = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'backup-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [{ digest: 'sha256:abc', key: 'sha256:abc' }],
  });

  const first = statSync(checkpoint).ino;

  await earlier.close();

  const gone = existsSync(checkpoint);

  const later = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'backup-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [],
  });

  expect(statSync(checkpoint).ino).toBe(first);
  expect(gone).toBeFalse();
  expect(existsSync(join(tree, 'images'))).toBeFalse();

  await later.close();
});

test('#start allocates the reserve file', async () => {
  const ctx = await setupTest({ reserveFileBytes: 65_536 });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(statSync(join(ctx.dataDir, 'reserve')).blocks * 512).toBeGreaterThanOrEqual(65_536);
});

test('#start allocates the reserve file again after someone removed it', async () => {
  const ctx = await setupTest({ reserveFileBytes: 65_536 });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await rm(join(ctx.dataDir, 'reserve'));

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(existsSync(join(ctx.dataDir, 'reserve'))).toBeTrue();
});

test('#start logs and skips a reserve file that would take more than half the free space', async () => {
  const ctx = await setupTest({ reserveFileBytes: Number.MAX_SAFE_INTEGER });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(existsSync(join(ctx.dataDir, 'reserve'))).toBeFalse();

  expect(ctx.logs).toContain(
    `INFO impd.xfs too little free space for the ${String(Number.MAX_SAFE_INTEGER)}-byte reserve file`,
  );
});

test('#measureUsage counts the blocks of each imp and its checkpoints through FIEMAP', async () => {
  // a tmpfs /tmp has no extents for FIEMAP to map, and /var/tmp is disk-backed
  const ctx = await setupTest({ parentDir: '/var/tmp' });

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:abc' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, Buffer.alloc(1_048_576, 1));
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  const report = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: ['cp-1'], sleepKeys: [] },
    { impId: 'b', checkpointIds: [], sleepKeys: [] },
  ]);

  expect(report.isPartial).toBeFalse();

  expect(report.imps.get('a')).toStrictEqual({
    exclusiveBytes: 2_097_152,
    sharedBytes: 0,
    isUpperBound: false,
  });

  expect(report.imps.get('b')).toStrictEqual({
    exclusiveBytes: statSync(ctx.backend.resolveImpPaths('b').disk).blocks * 512,
    sharedBytes: 0,
    isUpperBound: false,
  });
});

test('#measureUsage gives each read a deadline that is 20 s after the time of its clock', async () => {
  const deadlines: number[] = [];

  const ctx = await setupTest({
    now: () => 5000,
    readFileExtents: (_path, deadline) => {
      deadlines.push(deadline);

      return Promise.resolve({ extents: [], isComplete: true });
    },
  });

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.measureUsage([{ impId: 'a', checkpointIds: [], sleepKeys: [] }]);

  expect(new Set(deadlines)).toStrictEqual(new Set([25_000]));
});

test('#measureUsage passes the clock to each read, so a read gives up on the clock', async () => {
  const reads: number[] = [];

  const ctx = await setupTest({
    now: () => 5000,
    readFileExtents: (_path, _deadline, now) => {
      reads.push(now());

      return Promise.resolve({ extents: [], isComplete: true });
    },
  });

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.measureUsage([{ impId: 'a', checkpointIds: [], sleepKeys: [] }]);

  expect(new Set(reads)).toStrictEqual(new Set([5000]));
});

test('#measureUsage leaves out the imp a pass cut short at, and the imps after it', async () => {
  const fiemap = buildStubFiemap();

  const ctx = await setupTest({ readFileExtents: fiemap.readFileExtents });

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'sha256:abc' });

  fiemap.setCut(ctx.backend.resolveImpPaths('b').disk, true);

  const report = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: [], sleepKeys: [] },
    { impId: 'b', checkpointIds: [], sleepKeys: [] },
    { impId: 'c', checkpointIds: [], sleepKeys: [] },
  ]);

  expect(fiemap.reads).toStrictEqual([
    join(ctx.dataDir, 'images', 'abc', 'rootfs.ext4'),
    ctx.backend.resolveImpPaths('a').disk,
    ctx.backend.resolveImpPaths('b').disk,
  ]);

  expect(report.isPartial).toBeTrue();
  expect([...report.imps.keys()]).toStrictEqual(['a']);
});

test('#measureUsage starts the next pass at the imp the last one cut short at', async () => {
  const fiemap = buildStubFiemap();

  const ctx = await setupTest({ readFileExtents: fiemap.readFileExtents });

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:abc' });
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'sha256:abc' });

  fiemap.setCut(ctx.backend.resolveImpPaths('b').disk, true);

  const imps = [
    { impId: 'a', checkpointIds: [], sleepKeys: [] },
    { impId: 'b', checkpointIds: [], sleepKeys: [] },
    { impId: 'c', checkpointIds: [], sleepKeys: [] },
  ];

  await ctx.backend.measureUsage(imps);

  fiemap.setCut(ctx.backend.resolveImpPaths('b').disk, false);

  fiemap.reads.length = 0;

  const report = await ctx.backend.measureUsage(imps);

  expect(fiemap.reads).toStrictEqual([
    join(ctx.dataDir, 'images', 'abc', 'rootfs.ext4'),
    ctx.backend.resolveImpPaths('b').disk,
    ctx.backend.resolveImpPaths('c').disk,
    ctx.backend.resolveImpPaths('a').disk,
  ]);

  expect(report.isPartial).toBeFalse();
  expect([...report.imps.keys()]).toStrictEqual(['b', 'c', 'a']);
});

test('#measureUsage counts a checkpoint removed during the pass as empty', async () => {
  const fiemap = buildStubFiemap();

  const ctx = await setupTest({ readFileExtents: fiemap.readFileExtents });

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  fiemap.setExtents(ctx.backend.resolveImpPaths('a').disk, [
    { logical: 0, physical: 1_048_576, length: 4096, flags: 0 },
  ]);

  fiemap.setExtents(join(ctx.backend.resolveImpPaths('a').checkpointsDir, 'cp-1', 'disk.ext4'), [
    { logical: 0, physical: 2_097_152, length: 8192, flags: 0 },
  ]);

  fiemap.removeBefore(join(ctx.backend.resolveImpPaths('a').checkpointsDir, 'cp-1', 'disk.ext4'));

  const report = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: ['cp-1'], sleepKeys: [] },
  ]);

  expect(report.isPartial).toBeFalse();

  expect(report.imps.get('a')).toStrictEqual({
    exclusiveBytes: 4096,
    sharedBytes: 0,
    isUpperBound: false,
  });
});

test('#measureUsage rethrows a FIEMAP failure on a file that still exists', async () => {
  const fiemap = buildStubFiemap();

  const ctx = await setupTest({ readFileExtents: fiemap.readFileExtents });

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  fiemap.failAt(ctx.backend.resolveImpPaths('a').disk, new Error('EIO: i/o error'));

  await expect(
    ctx.backend.measureUsage([{ impId: 'a', checkpointIds: [], sleepKeys: [] }]),
  ).rejects.toThrowWithMessage(Error, 'EIO: i/o error');
});

test('#readUsage reports the used and available bytes of the data dir', async () => {
  const ctx = await setupTest();
  const usage = await ctx.backend.readUsage();

  const stats = statfsSync(ctx.dataDir);

  // other writers share the temp dir's filesystem, so its counts may move a little
  expect(usage.usedBytes).toBeWithin(
    (stats.blocks - stats.bfree) * stats.bsize - 64 * 1024 ** 2,
    (stats.blocks - stats.bfree) * stats.bsize + 64 * 1024 ** 2,
  );

  expect(usage.availableBytes).toBeWithin(
    stats.bavail * stats.bsize - 64 * 1024 ** 2,
    stats.bavail * stats.bsize + 64 * 1024 ** 2,
  );
});

test('#writeArtifactTree stores the files in the artifact directory', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('new-op1', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  const stored = join(buildArtifactsDir(ctx.dataDir), 'new-op1', 'rootfs.ext4');

  expect(readFileSync(stored, 'utf8')).toBe('rootfs');
});

test('#writeArtifactTree returns the bytes it stored', async () => {
  const ctx = await setupTest();

  const bytes = await ctx.backend.writeArtifactTree('new-op1', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'x'.repeat(5000));
  });

  expect(bytes).toBeGreaterThanOrEqual(5000);
});

test('#writeArtifactTree starts from an empty directory when a crash left files under the key', async () => {
  const ctx = await setupTest();

  mkdirSync(join(buildArtifactsDir(ctx.dataDir), 'new-op1'), { recursive: true });
  writeFileSync(join(buildArtifactsDir(ctx.dataDir), 'new-op1', 'stale'), 'stale');

  await ctx.backend.writeArtifactTree('new-op1', () => Promise.resolve());

  const staged = join(buildArtifactsDir(ctx.dataDir), 'new-op1');

  expect(readdirSync(staged)).toStrictEqual([]);
});

test('#captureArtifactDisk copies the imp disk into the artifact directory', async () => {
  const ctx = await setupTest();

  const disk = ctx.backend.resolveImpPaths('a').disk;

  mkdirSync(dirname(disk), { recursive: true });
  writeFileSync(disk, 'disk of a');

  await ctx.backend.captureArtifactDisk('new-op1', 'a');

  writeFileSync(disk, 'disk after');

  const stored = join(buildArtifactsDir(ctx.dataDir), 'new-op1', 'disk.ext4');

  expect(readFileSync(stored, 'utf8')).toBe('disk of a');
});

test('#renameArtifact moves the files to the key', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('new-op1', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  await ctx.backend.renameArtifact('new-op1', 'img-one');

  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual(['img-one']);
});

test('#renameArtifact finds the files moved when it runs again', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('new-op1', () => Promise.resolve());
  await ctx.backend.renameArtifact('new-op1', 'img-one');

  const repeated = ctx.backend.renameArtifact('new-op1', 'img-one');

  await expect(repeated).resolves.toBeUndefined();
});

test('#renameArtifact refuses files that exist under neither name', async () => {
  const ctx = await setupTest();

  mkdirSync(buildArtifactsDir(ctx.dataDir), { recursive: true });

  await expect(ctx.backend.renameArtifact('new-none', 'img-one')).rejects.toThrow();
});

test('#removeArtifact removes the files of one artifact and leaves the others', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('img-two', () => Promise.resolve());
  await ctx.backend.removeArtifact('img-one');

  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual(['img-two']);
});

test('#readArtifactKeys lists the keys that start with the prefix', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('fetch-aa-img-one', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('fetch-bb-img-two', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('img-three', () => Promise.resolve());

  await expect(ctx.backend.readArtifactKeys('fetch-aa-')).resolves.toStrictEqual([
    'fetch-aa-img-one',
  ]);
});

test('#readArtifactKeys lists nothing when no artifact was ever written', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.readArtifactKeys('fetch-')).resolves.toStrictEqual([]);
});

test('#removeArtifact does nothing for files that are already gone', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.removeArtifact('img-one')).resolves.toBeUndefined();
});

test('#removeArtifact flushes the artifact directory before returning, including on retry', async () => {
  const ctx = await setupTest();

  const artifacts = buildArtifactsDir(ctx.dataDir);

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());

  ctx.flushes.length = 0;

  await ctx.backend.removeArtifact('img-one');
  await ctx.backend.removeArtifact('img-one');

  expect({ entries: readdirSync(artifacts), flushes: ctx.flushes }).toStrictEqual({
    entries: [],
    flushes: [
      { path: artifacts, isPresent: true },
      { path: artifacts, isPresent: true },
    ],
  });
});

test.each([{ key: '../victim' }, { key: '..' }, { key: '/etc' }, { key: '' }])(
  '#removeArtifact refuses the key $key and removes nothing outside the folder',
  async (row) => {
    const ctx = await setupTest();

    mkdirSync(join(ctx.dataDir, 'victim'), { recursive: true });
    writeFileSync(join(ctx.dataDir, 'victim', 'keep'), 'keep');

    await expect(ctx.backend.removeArtifact(row.key)).rejects.toThrow(/is not a storage key/u);

    expect(readFileSync(join(ctx.dataDir, 'victim', 'keep'), 'utf8')).toBe('keep');
  },
);

test('#writeArtifactTree refuses a key outside the artifacts folder', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.writeArtifactTree('../x', () => Promise.resolve())).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#captureArtifactDisk refuses a key outside the artifacts folder', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.captureArtifactDisk('../x', 'a')).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#openPart returns the path of a captured disk', async () => {
  const ctx = await setupTest();

  const disk = ctx.backend.resolveImpPaths('a').disk;

  mkdirSync(dirname(disk), { recursive: true });
  writeFileSync(disk, 'disk of a');

  await ctx.backend.captureArtifactDisk('img-one', 'a');

  const path = await ctx.backend.openPart('img-one', 'disk');

  expect({ path, content: readFileSync(path, 'utf8') }).toStrictEqual({
    path: join(buildArtifactsDir(ctx.dataDir), 'img-one', 'disk.ext4'),
    content: 'disk of a',
  });
});

test('#openPart returns the path of the root filesystem that a tar built', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  const path = await ctx.backend.openPart('img-one', 'disk');

  expect(path).toBe(join(buildArtifactsDir(ctx.dataDir), 'img-one', 'rootfs.ext4'));
});

test('#openPart refuses a key outside the artifacts folder', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.openPart('../x', 'disk')).rejects.toThrow(/is not a storage key/u);
});

test('#readPartState says present for a disk file that is there', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for an artifact with no disk file', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', async (directory) => {
    await Bun.write(join(directory, 'config.json'), '{}');
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says missing for an artifact whose folder is gone', async () => {
  const ctx = await setupTest();
  const outcome = await ctx.backend.readPartState('img-gone', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says unreadable for a disk file that a stat fails on with another error', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    symlinkSync('rootfs.ext4', join(directory, 'rootfs.ext4'));

    return Promise.resolve();
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('unreadable');
});

test('#readPartState finds the disk of a migrated image in the old layout', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  const outcome = await ctx.backend.readPartState('sha256:abc', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for a migrated image whose files are gone', async () => {
  const ctx = await setupTest();
  const outcome = await ctx.backend.readPartState('sha256:abc', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState finds the disk of a migrated checkpoint in the old layout', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-1');

  const outcome = await ctx.backend.readPartState('a/cp-1', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for a key the backend cannot place', async () => {
  const ctx = await setupTest();
  const outcome = await ctx.backend.readPartState('../x', 'disk');

  expect(outcome).toBe('missing');
});

test('#renameArtifact refuses a key outside the artifacts folder', async () => {
  const ctx = await setupTest();

  await expect(ctx.backend.renameArtifact('new-op1', '../x')).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#start keeps the artifact files that no image row names', async () => {
  const ctx = await setupTest();

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'bytes');

    return Promise.resolve();
  });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual(['img-one']);
});

test('#dropUnnamed removes the staging of an operation that ended and keeps a running one', async () => {
  const ctx = await setupTest();

  const deadOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const runningOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef9';

  for (const key of [
    `new-${deadOperation}`,
    `new-${runningOperation}`,
    `fetch-${deadOperation}-img-1`,
  ]) {
    await ctx.backend.writeArtifactTree(key, (directory) => {
      writeFileSync(join(directory, 'disk.ext4'), 'bytes');

      return Promise.resolve();
    });
  }

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([runningOperation]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect(swept).toStrictEqual({
    dropped: [
      { kind: 'artifact', id: `fetch-${deadOperation}-img-1` },
      { kind: 'artifact', id: `new-${deadOperation}` },
    ],
    kept: [],
  });

  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual([`new-${runningOperation}`]);
});

test('#dropUnnamed keeps an artifact key that no row names unless it takes orphans', async () => {
  const ctx = await setupTest();

  for (const key of ['img-named', 'img-unknown']) {
    await ctx.backend.writeArtifactTree(key, (directory) => {
      writeFileSync(join(directory, 'disk.ext4'), 'bytes');

      return Promise.resolve();
    });
  }

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set(['img-named']),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  const kept = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: false,
  });

  expect(kept).toStrictEqual({
    dropped: [],
    kept: [
      {
        kind: 'artifact',
        id: 'img-unknown',
        location: join(buildArtifactsDir(ctx.dataDir), 'img-unknown'),
        bytes: expect.toBePositive(),
        createdAt: expect.toBeValidDate(),
        snapshots: [],
      },
    ],
  });

  const taken = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  expect(taken).toStrictEqual({ dropped: [{ kind: 'artifact', id: 'img-unknown' }], kept: [] });
  expect(readdirSync(buildArtifactsDir(ctx.dataDir))).toStrictEqual(['img-named']);
});

test('#removeImpDisk keeps a pinned checkpoint of the legacy layout readable at its key', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-pinned');
  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-loose');

  await ctx.backend.removeImpDisk('a', [
    { id: 'cp-pinned', key: 'a/cp-pinned', isPinned: true },
    { id: 'cp-loose', key: 'a/cp-loose', isPinned: false },
  ]);

  const kept = await ctx.backend.openPart('a/cp-pinned', 'disk');

  expect(existsSync(kept)).toBeTrue();

  const loose = await ctx.backend.openPart('a/cp-loose', 'disk');

  expect(existsSync(loose)).toBeFalse();
  expect(existsSync(ctx.backend.resolveImpPaths('a').checkpointsDir)).toBeFalse();
});

test('#removeArtifact removes a pinned checkpoint of the legacy layout that outlived its imp', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  seedLegacyCheckpointFiles(ctx.backend, 'a', 'cp-pinned');

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-pinned', key: 'a/cp-pinned', isPinned: true }]);

  const kept = await ctx.backend.openPart('a/cp-pinned', 'disk');

  await ctx.backend.removeArtifact('a/cp-pinned');

  expect(existsSync(kept)).toBeFalse();

  const retiredDir = join(buildArtifactsDir(ctx.dataDir), 'retired', 'a');

  expect(existsSync(retiredDir)).toBeFalse();
});

test('#removeImpDisk leaves the files of a pinned checkpoint of a new key where they are', async () => {
  const ctx = await setupTest();

  await ctx.backend.createImpDisk('a', { kind: 'empty' });

  await ctx.backend.writeArtifactTree('cp-new', (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'bytes');

    return Promise.resolve();
  });

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-new', key: 'cp-new', isPinned: true }]);

  const part = await ctx.backend.openPart('cp-new', 'disk');

  expect(readFileSync(part, 'utf8')).toBe('bytes');
});

test('#openStage makes the staging folder of a sleep in the snapshot folder of its imp', async () => {
  const ctx = await setupTest();
  const directory = await ctx.backend.openStage(buildSleepStageKey('imp-a', 'op1'));

  expect(directory).toBe(join(buildImpPaths(ctx.dataDir, 'imp-a').snapshotDir, 'new-op1'));
  expect(existsSync(directory)).toBeTrue();
});

test('#openStage keeps the files that its folder holds when it runs again', async () => {
  const ctx = await setupTest();

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'mem'), 'memory');

  const directory = await ctx.backend.openStage(key);

  expect(readFileSync(join(directory, 'mem'), 'utf8')).toBe('memory');
});

test('#renameArtifact moves a sleep stage to the artifact key, with its files', async () => {
  const ctx = await setupTest();

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'mem'), 'memory');

  await ctx.backend.renameArtifact(key, 'sl-op1');

  const storedFile = join(buildArtifactsDir(ctx.dataDir), 'sl-op1', 'mem');
  const stageDir = join(buildImpPaths(ctx.dataDir, 'imp-a').snapshotDir, 'new-op1');

  expect({
    stored: readFileSync(storedFile, 'utf8'),
    isStageKept: existsSync(stageDir),
  }).toStrictEqual({ stored: 'memory', isStageKept: false });
});

test('#renameArtifact finds a sleep stage moved when it runs again', async () => {
  const ctx = await setupTest();

  const key = buildSleepStageKey('imp-a', 'op1');

  await ctx.backend.openStage(key);
  await ctx.backend.renameArtifact(key, 'sl-op1');

  await expect(ctx.backend.renameArtifact(key, 'sl-op1')).resolves.toBeUndefined();
});

test('#renameArtifact flushes the artifact folder and the folder it left before it returns', async () => {
  const ctx = await setupTest();

  const key = buildSleepStageKey('imp-a', 'op1');

  await ctx.backend.openStage(key);
  await ctx.backend.renameArtifact(key, 'sl-op1');

  expect(ctx.flushes).toStrictEqual([
    { path: buildArtifactsDir(ctx.dataDir), isPresent: true },
    { path: buildImpPaths(ctx.dataDir, 'imp-a').snapshotDir, isPresent: true },
  ]);
});

test('#renameArtifact flushes the folders again when the stage already moved', async () => {
  const ctx = await setupTest();

  const key = buildSleepStageKey('imp-a', 'op1');

  await ctx.backend.openStage(key);
  await ctx.backend.renameArtifact(key, 'sl-op1');

  ctx.flushes.length = 0;

  await ctx.backend.renameArtifact(key, 'sl-op1');

  expect(ctx.flushes).toStrictEqual([
    { path: buildArtifactsDir(ctx.dataDir), isPresent: true },
    { path: buildImpPaths(ctx.dataDir, 'imp-a').snapshotDir, isPresent: true },
  ]);
});

test('#cloneMemory copies the memory of an artifact into a sleep stage', async () => {
  const ctx = await setupTest();

  const firstKey = buildSleepStageKey('imp-a', 'op1');

  const first = await ctx.backend.openStage(firstKey);

  writeFileSync(join(first, 'mem'), 'memory');

  await ctx.backend.renameArtifact(firstKey, 'sl-op1');

  const secondKey = buildSleepStageKey('imp-a', 'op2');

  const second = await ctx.backend.openStage(secondKey);

  writeFileSync(join(second, 'mem'), '');

  await ctx.backend.cloneMemory('sl-op1', secondKey);

  expect(readFileSync(join(second, 'mem'), 'utf8')).toBe('memory');
});

test('#measureUsage counts the memory of the sleep artifact of an imp for that imp alone', async () => {
  // a tmpfs /tmp has no extents for FIEMAP to map, and /var/tmp is disk-backed
  const ctx = await setupTest({ parentDir: '/var/tmp' });

  const key = buildSleepStageKey('a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), Buffer.alloc(1_048_576, 1));
  writeFileSync(join(stage, 'mem'), Buffer.alloc(1_048_576, 2));

  await ctx.backend.renameArtifact(key, 'sl-op1');

  const report = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: [], sleepKeys: ['sl-op1'] },
    { impId: 'b', checkpointIds: [], sleepKeys: [] },
  ]);

  expect([...report.imps.entries()]).toStrictEqual([
    ['a', { exclusiveBytes: 2_097_152, sharedBytes: 0, isUpperBound: false }],
    ['b', { exclusiveBytes: 0, sharedBytes: 0, isUpperBound: false }],
  ]);
});

test('#removeArtifact removes a sleep stage and leaves the other files of the snapshot folder', async () => {
  const ctx = await setupTest();

  const impPaths = buildImpPaths(ctx.dataDir, 'imp-a');
  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'mem'), 'memory');
  writeFileSync(impPaths.memTouched, 'touched');

  await ctx.backend.removeArtifact(key);

  expect(readdirSync(impPaths.snapshotDir)).toStrictEqual([basename(impPaths.memTouched)]);
});

test('#removeArtifact removes the memory files of an imported sleep and keeps the rest of its snapshot folder', async () => {
  const ctx = await setupTest();

  const impPaths = buildImpPaths(ctx.dataDir, 'imp-a');

  mkdirSync(impPaths.snapshotDir, { recursive: true });
  writeFileSync(impPaths.vmstate, 'state');
  writeFileSync(impPaths.memFile, 'memory');
  writeFileSync(impPaths.memTouched, 'touched');

  await ctx.backend.removeArtifact(buildLegacySleepKey('imp-a'));

  expect(readdirSync(impPaths.snapshotDir)).toStrictEqual([basename(impPaths.memTouched)]);
});

test('#openPart names the memory file of an imported sleep in its snapshot folder', async () => {
  const ctx = await setupTest();
  const memory = await ctx.backend.openPart(buildLegacySleepKey('imp-a'), 'mem');

  expect(memory).toBe(buildImpPaths(ctx.dataDir, 'imp-a').memFile);
});

test('#dropUnnamed keeps a template folder that a row names and reports one that none names', async () => {
  const ctx = await setupTest();

  const templates = buildTemplatesDir(ctx.dataDir);

  for (const name of ['named', 'unnamed']) {
    mkdirSync(join(templates, name), { recursive: true });
    writeFileSync(join(templates, name, 'mem'), 'memory');
  }

  writeFileSync(join(templates, 'placeholder.ext4'), '');

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set(['named']),
  };

  const swept = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: false,
  });

  expect({ swept, folders: readdirSync(templates).toSorted() }).toStrictEqual({
    swept: {
      dropped: [],
      kept: [
        {
          kind: 'artifact',
          id: 'templates/unnamed',
          location: join(templates, 'unnamed'),
          bytes: expect.toBePositive(),
          createdAt: expect.toBeValidDate(),
          snapshots: [],
        },
      ],
    },
    folders: ['named', 'placeholder.ext4', 'unnamed'],
  });
});

test('#dropUnnamed removes a template folder that no row names when it takes orphans', async () => {
  const ctx = await setupTest();

  const templates = buildTemplatesDir(ctx.dataDir);

  for (const name of ['named', 'unnamed']) {
    mkdirSync(join(templates, name), { recursive: true });
    writeFileSync(join(templates, name, 'mem'), 'memory');
  }

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set(['named']),
  };

  const swept = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  expect({ swept, folders: readdirSync(templates) }).toStrictEqual({
    swept: { dropped: [{ kind: 'artifact', id: 'templates/unnamed' }], kept: [] },
    folders: ['named'],
  });
});

test('#dropUnnamed removes template removal work and keeps build work for exit proof', async () => {
  const ctx = await setupTest();

  const templates = buildTemplatesDir(ctx.dataDir);

  for (const name of ['named', '.build-cut-short', '.gone-cut-short']) {
    mkdirSync(join(templates, name), { recursive: true });
    writeFileSync(join(templates, name, 'mem'), 'memory');
  }

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set(['named']),
  };

  const swept = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  expect({ swept, folders: readdirSync(templates).toSorted() }).toStrictEqual({
    swept: {
      dropped: [{ kind: 'artifact', id: 'templates/.gone-cut-short' }],
      kept: [],
    },
    folders: ['.build-cut-short', 'named'],
  });
});

test('#removeArtifact removes the folder of a template that an older impd built', async () => {
  const ctx = await setupTest();

  const folder = join(buildTemplatesDir(ctx.dataDir), 'abc');

  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'mem'), 'memory');

  await ctx.backend.removeArtifact('templates/abc');

  expect(existsSync(folder)).toBeFalse();
});

test('#start keeps a partial replacement and the old disk of open work through an orphan sweep', async () => {
  const ctx = await setupTest();

  const id = '01934910-0fed-7ed6-93e8-adf6858daa73';
  const staging = join(ctx.dataDir, 'staging');
  const replacement = join(staging, `op-${id}`, 'disk.ext4.part');
  const old = join(staging, `old-${id}`, 'disk.ext4');
  const closed = '01934910-0fed-7ed6-93e8-adf6858daa74';

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set([id]),
    templateKeys: new Set<string>(),
  };

  await Bun.write(replacement, 'partial');
  await Bun.write(old, 'original');
  await Bun.write(join(staging, `op-${closed}`, 'disk.ext4'), 'abandoned');
  await Bun.write(join(staging, `old-${closed}`, 'disk.ext4'), 'retired');
  await Bun.write(join(staging, 'unrelated'), 'other');
  await ctx.backend.start(live);
  await ctx.backend.dropUnnamed(() => Promise.resolve(live), { isDryRun: false, isOrphans: true });
  await ctx.backend.start(live);

  expect(readdirSync(staging).toSorted()).toStrictEqual([`old-${id}`, `op-${id}`, 'unrelated']);
  expect(readFileSync(replacement, 'utf8')).toBe('partial');
  expect(readFileSync(old, 'utf8')).toBe('original');
});
