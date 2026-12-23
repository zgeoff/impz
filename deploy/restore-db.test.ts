import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStubZfsMount } from '@impz/scripts/test-utils/create-stub-zfs-mount';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';
import { createTempDir } from '@zgeoff/testing/fs';

function setupTest() {
  const temp = createTempDir('imp-restore-db-');
  const stubsPath = join(temp.path, 'bin');
  const mountsPath = join(temp.path, 'mounts');

  // on a ZFS host the host's own data directory stays empty, and the files are on the dataset
  const dataPath = join(temp.path, 'data');
  const datasetPath = join(temp.path, 'dataset');

  for (const path of [stubsPath, mountsPath, dataPath, datasetPath]) {
    mkdirSync(path);
  }

  createStubBin(stubsPath, 'systemctl');

  return {
    stubsPath,
    mountsPath,
    dataPath,
    datasetPath,
    envFile: join(temp.path, 'imp-host.env'),
    env: {
      PATH: `${stubsPath}:${process.env['PATH'] ?? ''}`,
      TMPDIR: mountsPath,
      IMP_HOST_ENV_FILE: join(temp.path, 'imp-host.env'),
      IMP_HOST_DATA_DIR: dataPath,
    },
    writeFiles: (root: string, files: Readonly<Record<string, string>>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(root, name, '..'), { recursive: true });
        writeFileSync(join(root, name), text);
      }
    },

    // every file below a directory with its text, the time and random part of a saved set left out
    readFiles: (root: string) =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .map((path) => ({
          path: path.slice(root.length + 1).replace(/before-restore-[^\/]+/v, 'before-restore'),
          text: readFileSync(path, 'utf8'),
        }))
        .toSorted((one, other) =>
          `${one.path} ${one.text}`.localeCompare(`${other.path} ${other.text}`),
        ),
    readCalls: () => formatStubCalls(readStubCalls(stubsPath)),
  };
}

test('it puts the copy back on an XFS host while imp-host is stopped, and saves the database it replaces', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\nIMP_ZFS_ROOT=\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db/imp.sqlite-wal': 'upgraded journal',
    'db/imp.sqlite-shm': 'upgraded index',
    'db-copies/before.sqlite': 'copy',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite-shm', text: 'upgraded index' },
    { path: 'db/before-restore/imp.sqlite-wal', text: 'upgraded journal' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);

  expect(ctx.readCalls()).toBe('systemctl stop imp-host\nsystemctl start imp-host\n');
});

test('it puts the copy back on the dataset of a ZFS host, and leaves nothing mounted or on the host', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 0,
    stderr: '',
  });

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);

  expect(readdirSync(ctx.dataPath)).toStrictEqual([]);
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);

  expect(ctx.readCalls().replaceAll(/\S+\/mounts\/\S+/gv, '<mount>')).toBe(
    [
      'mount -t zfs tank/imp <mount>',
      'systemctl stop imp-host',
      'umount <mount>',
      'systemctl start imp-host',
      '',
    ].join('\n'),
  );
});

test('it puts the same copy back a second time on an XFS host, and keeps both databases it replaced', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  ctx.writeFiles(ctx.dataPath, { 'db/imp.sqlite': 'upgraded again' });

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(second.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded again' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);
});

test('it puts the same copy back a second time on a ZFS host, and keeps both databases it replaced', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded again' });

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(second.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded again' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);
});

test('it puts back a copy that was kept outside the data directory, readable by root alone', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded' });

  writeFileSync(join(ctx.stubsPath, 'kept.sqlite'), 'kept copy', { mode: 0o644 });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.stubsPath, 'kept.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(0);
  expect(readFileSync(join(ctx.datasetPath, 'db/imp.sqlite'), 'utf8')).toBe('kept copy');
  expect(statSync(join(ctx.datasetPath, 'db/imp.sqlite')).mode & 0o777).toBe(0o600);
});

test('it puts a database that an earlier run saved back with its journal', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'older',
    'db/before-restore-1/imp.sqlite': 'upgraded',
    'db/before-restore-1/imp.sqlite-wal': 'upgraded journal',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db/before-restore-1/imp.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(0);

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db/before-restore/imp.sqlite', text: 'older' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite-wal', text: 'upgraded journal' },
    { path: 'db/imp.sqlite', text: 'upgraded' },
    { path: 'db/imp.sqlite-wal', text: 'upgraded journal' },
  ]);
});

test('it leaves imp-host running when an XFS host has no such copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, { 'db/imp.sqlite': 'upgraded' });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/gone.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: `restore-db: no ${ctx.dataPath}/db-copies/gone.sqlite on this host, whose storage is xfs\nrestore-db: failed; nothing changed\n`,
  });

  expect(ctx.readCalls()).toBe('');
  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([{ path: 'db/imp.sqlite', text: 'upgraded' }]);
});

test('it leaves imp-host running and nothing mounted when a ZFS host has no such copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, { 'db/imp.sqlite': 'upgraded' });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/gone.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);
  expect(ctx.readCalls()).not.toInclude('systemctl');
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test('it leaves imp-host running when the dataset cannot be mounted', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/gone\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      "filesystem 'tank/gone' cannot be mounted: No such file or directory\nrestore-db: cannot mount tank/gone\nrestore-db: failed; nothing changed\n",
  });

  expect(ctx.readCalls()).not.toInclude('systemctl');
  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test.each([
  {
    env: 'IMP_STORAGE_BACKEND=zfs\n',
    refusal: 'says IMP_STORAGE_BACKEND=zfs with no IMP_ZFS_ROOT',
  },
  {
    env: 'IMP_STORAGE_BACKEND=btrfs\n',
    refusal: 'says IMP_STORAGE_BACKEND=btrfs; want xfs or zfs',
  },
])('it leaves imp-host running when the env file $refusal', (row) => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, row.env);

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: `restore-db: ${ctx.envFile} ${row.refusal}\nrestore-db: failed; nothing changed\n`,
  });

  expect(ctx.readCalls()).toBe('');
});

test('it starts imp-host on the database as it was when that database cannot be saved', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db/imp.sqlite-wal': 'upgraded journal',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'sync', {
    script: '#!/bin/bash\ncase "$2" in *before-restore*) echo "sync: no space" >&2; exit 1 ;; esac',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr:
      'sync: no space\nrestore-db: failed; the database is as it was, starting imp-host again\n',
  });

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(
    readdirSync(join(ctx.dataPath, 'db')).filter((name) => name.startsWith('imp')),
  ).toIncludeSameMembers(['imp.sqlite', 'imp.sqlite-wal']);
});

test('it finishes on a second run after one that failed between the old database and the copy', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db/imp.sqlite-wal': 'upgraded journal',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'mv', { script: '#!/bin/bash\nexit 1' });

  const first = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  rmSync(join(ctx.stubsPath, 'mv'));

  const second = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect([first.exitCode, second.exitCode]).toStrictEqual([1, 0]);
  expect(first.stderr.toString()).toInclude('run this again');

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(ctx.readFiles(ctx.dataPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite', text: 'upgraded' },
    { path: 'db/before-restore/imp.sqlite-wal', text: 'upgraded journal' },
    { path: 'db/imp.sqlite', text: 'copy' },
  ]);
});

test('it fails, saying the copy is in place, when imp-host does not start on it', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=xfs\n');

  ctx.writeFiles(ctx.dataPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'systemctl', {
    script: '#!/bin/bash\n[ "$1" != start ]',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString()).toInclude(
    'but imp-host did not start; see journalctl -u imp-host',
  );

  expect(readFileSync(join(ctx.dataPath, 'db/imp.sqlite'), 'utf8')).toBe('copy');
});

test('it starts imp-host again and leaves nothing mounted when the terminal goes away during the stop', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  // the stand-in runs below its call recorder, whose parent is the script
  createStubBin(ctx.stubsPath, 'systemctl', {
    script:
      '#!/bin/bash\n[ "$1" = stop ] || exit 0\nread -r _ _ _ script _ < "/proc/$PPID/stat"\nkill -HUP "$script"',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(129);

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);

  expect(ctx.readFiles(ctx.datasetPath)).toStrictEqual([
    { path: 'db-copies/before.sqlite', text: 'copy' },
    { path: 'db/imp.sqlite', text: 'upgraded' },
  ]);
});

test('it starts imp-host again after a failed stop when it cannot print', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'systemctl', { script: '#!/bin/bash\n[ "$1" != stop ]' });

  const result = Bun.spawnSync(
    [
      'bash',
      '-c',
      'exec bash "$0" "$1" 2> /dev/full',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(ctx.readCalls().match(/^systemctl .*$/gmv)).toStrictEqual([
    'systemctl stop imp-host',
    'systemctl start imp-host',
  ]);

  expect(readdirSync(ctx.mountsPath)).toStrictEqual([]);
});

test('it says the copy is in place, and where the replaced database is, when it fails after the swap', () => {
  const ctx = setupTest();

  writeFileSync(ctx.envFile, 'IMP_STORAGE_BACKEND=zfs\nIMP_ZFS_ROOT=tank/imp\n');
  createStubZfsMount(ctx.stubsPath, { dataset: 'tank/imp', directoryPath: ctx.datasetPath });

  ctx.writeFiles(ctx.datasetPath, {
    'db/imp.sqlite': 'upgraded',
    'db-copies/before.sqlite': 'copy',
  });

  createStubBin(ctx.stubsPath, 'sync', {
    script: '#!/bin/bash\ncase "$2" in */db) exit 1 ;; esac',
  });

  const result = Bun.spawnSync(
    [
      'bash',
      new URL('restore-db.sh', import.meta.url).pathname,
      join(ctx.dataPath, 'db-copies/before.sqlite'),
    ],
    { env: ctx.env },
  );

  expect(result.exitCode).toBe(1);

  expect(result.stderr.toString().replace(/before-restore-\S+/v, 'before-restore')).toBe(
    `restore-db: failed after it put ${ctx.dataPath}/db-copies/before.sqlite in place, starting imp-host on it; the database it replaced is in ${ctx.dataPath}/db/before-restore\n`,
  );

  expect(ctx.readCalls()).toEndWith('systemctl start imp-host\n');
  expect(readFileSync(join(ctx.datasetPath, 'db/imp.sqlite'), 'utf8')).toBe('copy');
});

test('it refuses to run without a copy, with its usage', () => {
  const ctx = setupTest();

  const result = Bun.spawnSync(['bash', new URL('restore-db.sh', import.meta.url).pathname], {
    env: ctx.env,
  });

  expect({ exitCode: result.exitCode, stderr: result.stderr.toString() }).toStrictEqual({
    exitCode: 2,
    stderr: `usage: restore-db.sh <copy>, such as ${ctx.dataPath}/db-copies/before-upgrade.sqlite\n`,
  });
});
