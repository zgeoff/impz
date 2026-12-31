import { expect, onTestFinished, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { waitFor } from '@zgeoff/testing';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createStubZfs } from './src/test-utils/create-stub-zfs';
import { createStubZpool } from './src/test-utils/create-stub-zpool';
import { pickZfsSuites } from './test-zfs';

function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-test-zfs-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    directoryPath: directory,
    moduleVersion: join(directory, 'zfs-version'),
    stubs: join(directory, 'stubs'),
    script: new URL('test-zfs.sh', import.meta.url).pathname,

    // The wrapper finds bun on PATH, where a test that stubs bun puts its stub, so such a test runs
    // the entry with this Bun.
    run: [process.execPath, new URL('test-zfs.ts', import.meta.url).pathname],
  };
}

test.each([
  {
    shard: undefined,
    suites: [
      'services/daemon/src/vm/storage/zfs',
      'services/daemon/src/features/moves/sets/create-fetch-operation.zfs.test.ts',
    ],
  },
  {
    shard: '',
    suites: [
      'services/daemon/src/vm/storage/zfs',
      'services/daemon/src/features/moves/sets/create-fetch-operation.zfs.test.ts',
    ],
  },
  {
    shard: '1',
    suites: [
      'services/daemon/src/vm/storage/zfs',
      'services/daemon/src/features/moves/sets/create-fetch-operation.zfs.test.ts',
    ],
  },
  { shard: '2', suites: ['services/daemon/src/vm/storage/zfs/create-zfs-disk-stages.test.ts'] },
  { shard: '3', suites: ['services/daemon/src/vm/storage/zfs/create-zfs-disk-stages.test.ts'] },
])('#pickZfsSuites selects the ZFS tests for shard $shard', (row) => {
  expect(pickZfsSuites(row.shard)).toStrictEqual(row.suites);
});

test('#pickZfsSuites rejects an unknown shard', () => {
  expect(() => pickZfsSuites('4')).toThrow('Unknown ZFS restore shard');
});

test.each([
  {
    name: 'manual',
    env: {},
    expected: '',
    suite:
      'services/daemon/src/vm/storage/zfs services/daemon/src/features/moves/sets/create-fetch-operation.zfs.test.ts',
  },
  {
    name: 'second shard',
    env: { IMP_ZFS_RESTORE_SHARD: '2' },
    expected: '2',
    suite: 'services/daemon/src/vm/storage/zfs/create-zfs-disk-stages.test.ts',
  },
])('it passes the $name selection to Bun and releases the pool', (row) => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');

  const recordEnv = ['IMP_TEST_ZFS_ROOT', 'IMP_TEST_ZFS_DIR', 'IMP_TEST_ZFS_RESTORE_SHARD'];

  createStubBin(ctx.stubs, 'bun', { recordEnv });

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      ...row.env,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(0);

  expect(calls.split('\n')).toStrictEqual([
    'id -u',
    'zpool list imptestPID',
    'zfs version',
    `zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none imptestPID ${work}/pool.img`,
    'zfs create -o mountpoint=legacy imptestPID/imp',
    `mount -t zfs imptestPID/imp ${work}/mnt`,
    `bun test --timeout=15000 ${row.suite}`,
    `  IMP_TEST_ZFS_ROOT=imptestPID/imp IMP_TEST_ZFS_DIR=${work}/mnt IMP_TEST_ZFS_RESTORE_SHARD=${row.expected}`,
    `umount -R ${work}/mnt`,
    'zpool list -H -o name',
    'zpool status -P imptestPID',
    'zpool destroy -f imptestPID',
    'zpool list -H -o name',
    'zpool status -P',
    '',
  ]);

  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
  expect(existsSync(work)).toBeTrue();
});

test('it removes a work dir it created itself', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(existsSync(work)).toBeFalse();
});

test('it refuses a pool name that is taken and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubBin(ctx.stubs, 'zpool');
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toMatch(
    /^test-zfs: a pool named imptest\d+ already exists; refusing to touch it\n$/u,
  );

  expect(calls).toBe('id -u\nzpool list imptestPID\n');
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it refuses a work dir that already holds a pool.img and leaves the file as it was', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  writeFileSync(join(work, 'pool.img'), 'another run');
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `test-zfs: ${work}/pool.img already exists; refusing to touch it\n`,
  );

  expect(calls).toBe('id -u\nzpool list imptestPID\n');
  expect(readFileSync(join(work, 'pool.img'), 'utf8')).toBe('another run');
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it refuses a work dir that already holds a mnt and leaves it in place', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(join(work, 'mnt'), { recursive: true });
  writeFileSync(join(work, 'mnt', 'kept'), 'another run');
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `test-zfs: ${work}/mnt already exists; refusing to touch it\n`,
  );

  expect(calls).toBe('id -u\nzpool list imptestPID\n');
  expect(readFileSync(join(work, 'mnt', 'kept'), 'utf8')).toBe('another run');
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
});

test('it destroys the pool it created and removes its file when the dataset cannot be made', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs, { create: 'fails' });
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(1);

  expect(calls.split('\n')).toStrictEqual([
    'id -u',
    'zpool list imptestPID',
    'zfs version',
    `zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none imptestPID ${work}/pool.img`,
    'zfs create -o mountpoint=legacy imptestPID/imp',
    `umount -R ${work}/mnt`,
    'zpool list -H -o name',
    'zpool status -P imptestPID',
    'zpool destroy -f imptestPID',
    'zpool list -H -o name',
    'zpool status -P',
    '',
  ]);

  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it never destroys a pool when its own create fails', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { create: 'fails' });
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(result.exitCode).toBe(1);

  expect(calls.split('\n')).toStrictEqual([
    'id -u',
    'zpool list imptestPID',
    'zfs version',
    `zpool create -o ashift=12 -O compression=lz4 -O atime=off -O xattr=sa -O mountpoint=none imptestPID ${work}/pool.img`,
    `umount -R ${work}/mnt`,
    'zpool list -H -o name',
    'zpool list -H -o name',
    'zpool status -P',
    '',
  ]);

  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it keeps the pool file and says so when the pool will not go', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'fails' });
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replaceAll(/imptest\d+/gu, 'imptestPID')).toBe(
    `test-zfs: could not destroy imptestPID; its file stays at ${work}/pool.img\n`,
  );

  expect(existsSync(join(work, 'pool.img'))).toBeTrue();
});

test('it refuses a pool.img that is a symlink and leaves the link and its target as they were', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');
  const target = join(ctx.directoryPath, 'another-pool.img');

  mkdirSync(work);
  writeFileSync(target, 'another run');
  symlinkSync(target, join(work, 'pool.img'));
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `test-zfs: ${work}/pool.img already exists; refusing to touch it\n`,
  );

  expect(readlinkSync(join(work, 'pool.img'))).toBe(target);
  expect(readFileSync(target, 'utf8')).toBe('another run');
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it stops the test run and releases all it made when it gets SIGTERM', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');
  const started = join(ctx.directoryPath, 'tests-started');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun', { script: `#!/bin/bash\n: >'${started}'; exec sleep 30` });

  const subprocess = Bun.spawn(ctx.run, {
    stdout: 'ignore',
    stderr: 'ignore',
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await waitFor(() => readFileSync(started), { timeoutMs: 10_000 });

  subprocess.kill('SIGTERM');

  const exitCode = await subprocess.exited;

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(exitCode).toBe(143);

  expect(calls.split('\n').slice(-7)).toStrictEqual([
    `umount -R ${work}/mnt`,
    'zpool list -H -o name',
    'zpool status -P imptestPID',
    'zpool destroy -f imptestPID',
    'zpool list -H -o name',
    'zpool status -P',
    '',
  ]);

  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
  expect(existsSync(join(work, 'mnt'))).toBeFalse();
});

test('it destroys the pool and removes its file when SIGTERM comes during the pool create', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');
  const startedMarker = join(ctx.directoryPath, 'create-started');
  const release = join(ctx.directoryPath, 'create-release');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { create: { startedMarker, release } });
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const subprocess = Bun.spawn(ctx.run, {
    stdout: 'ignore',
    stderr: 'ignore',
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  onTestFinished(() => {
    subprocess.kill('SIGKILL');
  });

  await waitFor(() => readFileSync(startedMarker), { timeoutMs: 10_000 });

  // The create holds until the release, so the signal lands inside it.
  subprocess.kill('SIGTERM');

  writeFileSync(release, '');

  const exitCode = await subprocess.exited;

  const calls = formatStubCalls(readStubCalls(ctx.stubs)).replaceAll(/imptest\d+/gu, 'imptestPID');

  expect(exitCode).toBe(143);

  expect(calls.split('\n').slice(-7)).toStrictEqual([
    `umount -R ${work}/mnt`,
    'zpool list -H -o name',
    'zpool status -P imptestPID',
    'zpool destroy -f imptestPID',
    'zpool list -H -o name',
    'zpool status -P',
    '',
  ]);

  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
});

test('it keeps the pool file and fails while a pool still uses it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { destroy: 'ignored' });
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toBe(`test-zfs: a pool still uses ${work}/pool.img; it stays\n`);
  expect(existsSync(join(work, 'pool.img'))).toBeTrue();
});

test('it removes its pool file while another pool uses a vdev path that only starts with it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  writeFileSync(join(ctx.stubs, 'pools'), `tank ${work}/pool.img old\n`);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe(`tank ${work}/pool.img old\n`);
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
});

test('it keeps the pool file and fails while another pool uses a vdev path equal to it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  writeFileSync(join(ctx.stubs, 'pools'), `tank ${work}/pool.img\n`);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toBe(`test-zfs: a pool still uses ${work}/pool.img; it stays\n`);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe(`tank ${work}/pool.img\n`);
  expect(existsSync(join(work, 'pool.img'))).toBeTrue();
});

test('it makes a work dir that does not exist yet, parents included', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'not', 'yet', 'work');

  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(existsSync(work)).toBeFalse();
  expect(existsSync(join(ctx.directoryPath, 'not', 'yet'))).toBeTrue();
});

test('it destroys its pool and removes the file when the work dir path holds spaces', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work dir');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
});

test('it destroys its pool and removes the file when the work dir path holds a state word', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work  ONLINE dir');

  mkdirSync(work);
  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.stubs, 'pools'), 'utf8')).toBe('');
  expect(existsSync(join(work, 'pool.img'))).toBeFalse();
});

test('it keeps the pool file and fails when zpool cannot say what uses it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  mkdirSync(work);
  createStubZpool(ctx.stubs, { queries: 'fail' });
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);
  createStubBin(ctx.stubs, 'mount');
  createStubBin(ctx.stubs, 'umount');
  createStubBin(ctx.stubs, 'bun');

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toBe(
    `test-zfs: zpool cannot say which pools use ${work}/pool.img; it stays\n`,
  );

  expect(existsSync(join(work, 'pool.img'))).toBeTrue();
});

test('it refuses to run as a user other than root and touches nothing', () => {
  const ctx = setupTest();
  const work = join(ctx.directoryPath, 'work');

  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 1000' });
  createStubZfs(ctx.stubs);

  const result = Bun.spawnSync([ctx.script], {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: `test-zfs: run as root: sudo env "PATH=$PATH" ${ctx.script}\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('id -u\n');
  expect(existsSync(work)).toBeFalse();
});

test('it refuses to run when the zfs module is not loaded and touches nothing', () => {
  const ctx = setupTest();
  const work = join(ctx.directoryPath, 'work');

  createStubZpool(ctx.stubs);
  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);

  const result = Bun.spawnSync([ctx.script], {
    env: {
      PATH: `${ctx.stubs}:${process.env['PATH'] ?? ''}`,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: join(ctx.directoryPath, 'no-zfs-module', 'version'),
    },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'test-zfs: the zfs kernel module is not loaded (modprobe zfs)\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('id -u\n');
  expect(existsSync(work)).toBeFalse();
});

test('it refuses to run when zpool is missing and touches nothing', () => {
  const ctx = setupTest();

  writeFileSync(ctx.moduleVersion, '2.3.4-1\n');

  const work = join(ctx.directoryPath, 'work');

  createStubBin(ctx.stubs, 'id', { script: '#!/bin/bash\necho 0' });
  createStubZfs(ctx.stubs);

  const result = Bun.spawnSync(ctx.run, {
    env: {
      PATH: ctx.stubs,
      IMP_ZFS_TEST_DIR: work,
      IMP_ZFS_TEST_GIB: '1',
      IMP_ZFS_MODULE_VERSION_FILE: ctx.moduleVersion,
    },
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: 'test-zfs: zpool is missing; install zfsutils-linux\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.stubs))).toBe('id -u\n');
  expect(existsSync(work)).toBeFalse();
});
