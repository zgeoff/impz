import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubLosetup } from '@impz/scripts/test-utils/create-stub-losetup';
import { createStubMountpoint } from '@impz/scripts/test-utils/create-stub-mountpoint';
import { formatStubCalls } from '@impz/shared/test-utils/format-stub-calls';
import { createStubBin, readStubCalls } from '@zgeoff/testing/bin';

// /dev/zfs is a fixed path, so the zfs steps after its check go untested here.
// mknod records into its own file, because the script calls it once for each
// loop device this host has.
function setupTest() {
  const directory = mkdtempSync(join(tmpdir(), 'imp-setup-storage-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  mkdirSync(join(directory, 'data'));

  return {
    directoryPath: directory,
    nodesPath: join(directory, 'nodes'),
    root: join(directory, 'imp'),
    file: join(directory, 'data', 'imp.xfs'),
    script: new URL('setup-storage.sh', import.meta.url).pathname,
  };
}

test('it refuses a storage backend other than xfs or zfs', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'mountpoint');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_BACKEND: 'btrfs',
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: 'setup-storage: IMP_STORAGE_BACKEND is btrfs; use xfs or zfs\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses the zfs backend without a dataset in IMP_ZFS_ROOT', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'zfs');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`, IMP_STORAGE_BACKEND: 'zfs' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr:
      'setup-storage: IMP_STORAGE_BACKEND=zfs needs IMP_ZFS_ROOT, the dataset for /var/lib/imp\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('');
});

test('it refuses to start without a mount at /var/lib/imp when loop files are off', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'mountpoint', { script: '#!/bin/bash\nexit 1' });

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`, IMP_STORAGE_LOOP: '0' },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr:
      'setup-storage: nothing is mounted at /var/lib/imp; mount a host XFS directory with reflink there\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath))).toBe('mountpoint -q /var/lib/imp\n');
});

test('it refuses a loop file whose directory is not a mount, since it would go with the container', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'mountpoint', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'truncate');
  createStubBin(ctx.directoryPath, 'mkfs.xfs');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_FILE: join(ctx.directoryPath, 'data', 'imp.xfs'),
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `setup-storage: ${ctx.directoryPath}/data is not a mount; mount a host directory there for ${ctx.directoryPath}/data/imp.xfs\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    'mountpoint -q /var/lib/imp',
    `mountpoint -q ${ctx.directoryPath}/data`,
    '',
  ]);
});

test('it refuses a filesystem already mounted at /var/lib/imp that is not XFS, and leaves it mounted', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'mountpoint');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho ext4' });
  createStubBin(ctx.directoryPath, 'umount');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}` },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: 'setup-storage: /var/lib/imp already mounted\n',
    stderr: 'setup-storage: /var/lib/imp is ext4; imp needs XFS with reflink\n',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    'mountpoint -q /var/lib/imp',
    'findmnt -n -o FSTYPE --mountpoint /var/lib/imp',
    '',
  ]);
});

test('it requires the schema check acknowledgement before probing a mounted filesystem', () => {
  const ctx = setupTest();

  createStubBin(ctx.directoryPath, 'mountpoint');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'mktemp', { script: '#!/bin/bash\nexit 99' });

  createStubBin(ctx.directoryPath, 'impd', {
    script: '#!/bin/bash\necho IMP_SUBNET=10.66.0.0/16',
  });

  const result = Bun.spawnSync(['bash', ctx.script, 'impd', '--network-env', '--check-database'], {
    env: {
      PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
    },
  });

  expect({
    exitCode: result.exitCode,
    stderr: result.stderr.toString(),
    calls: readStubCalls(ctx.directoryPath).map((call) => call.name),
  }).toStrictEqual({
    exitCode: 1,
    stderr: 'setup-storage: impd does not support the startup database check\n',
    calls: ['mountpoint', 'findmnt', 'impd'],
  });
});

test('it creates a sparse XFS loop file, mounts it and checks that it reflinks', () => {
  const ctx = setupTest();

  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubBin(ctx.directoryPath, 'truncate');
  createStubBin(ctx.directoryPath, 'mkfs.xfs');
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777 (lost)' });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.directoryPath, 'umount');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
      IMP_STORAGE_GIB: '8',
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: `setup-storage: creating 8 GiB sparse ${ctx.file}\nsetup-storage: mounted ${ctx.file} on ${ctx.root}\n`,
    stderr: '',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `truncate -s 8G ${ctx.file}`,
    `mkfs.xfs -q -m reflink=1 -i nrext64=0,exchange=0 -n parent=0 ${ctx.file}`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    '',
  ]);

  expect(formatStubCalls(readStubCalls(ctx.nodesPath))).toInclude('mknod /dev/loop7777 b 7 7777\n');
  expect(readdirSync(ctx.root)).toStrictEqual([]);
});

test('it mounts a loop file that exists already without formatting it again', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubBin(ctx.directoryPath, 'truncate');
  createStubBin(ctx.directoryPath, 'mkfs.xfs');
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777 (lost)' });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: `setup-storage: mounted ${ctx.file} on ${ctx.root}\n`,
    stderr: '',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    '',
  ]);
});

test('it refuses a loop file that a loop device still holds, so two kernels never write one XFS', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { attached: '/dev/loop3' });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `setup-storage: ${ctx.file} is still attached to /dev/loop3; wait for it to detach, or losetup -d it once nothing uses it\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    '',
  ]);
});

test('it tries another loop device when another container takes the free one first', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777', busyAttaches: 1 });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect(result.exitCode).toBe(0);

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    '',
  ]);
});

test('it gives up after five loop devices are taken before it can attach one', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777', busyAttaches: 5 });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `setup-storage: no loop device for ${ctx.file} after 5 tries\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    '',
  ]);
});

test('it fails when the kernel has no free loop device', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath);
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: 'setup-storage: no free loop device; is /dev/loop-control passed in?\n',
  });
});

test('it detaches the loop device and fails when the mount fails', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777' });

  createStubBin(ctx.directoryPath, 'mount', {
    script: "#!/bin/bash\necho 'mount: wrong fs type' >&2; exit 32",
  });

  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: '',
    stderr: `mount: wrong fs type\nsetup-storage: cannot mount /dev/loop7777 (${ctx.file}) on ${ctx.root}\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    '',
  ]);
});

test('it unmounts its own loop file and fails when the filesystem cannot reflink', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777' });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.directoryPath, 'umount');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: `setup-storage: mounted ${ctx.file} on ${ctx.root}\n`,
    stderr: `setup-storage: ${ctx.root} is XFS without reflink (from ${ctx.file}); recreate it with mkfs.xfs -m reflink=1\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    `umount ${ctx.root}`,
    '',
  ]);

  expect(readdirSync(ctx.root)).toStrictEqual([]);
});

test('it unmounts its own loop file and fails when the loop file holds no XFS', () => {
  const ctx = setupTest();

  writeFileSync(ctx.file, '');
  createStubMountpoint(ctx.directoryPath, [ctx.root]);
  createStubLosetup(ctx.directoryPath, { free: '/dev/loop7777' });
  createStubBin(ctx.directoryPath, 'mount');
  createStubBin(ctx.directoryPath, 'umount');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho ext4' });
  createStubBin(ctx.nodesPath, 'mknod');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: {
      PATH: `${ctx.nodesPath}:${ctx.directoryPath}:${process.env['PATH'] ?? ''}`,
      IMP_STORAGE_ROOT: ctx.root,
      IMP_STORAGE_FILE: ctx.file,
    },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: `setup-storage: mounted ${ctx.file} on ${ctx.root}\n`,
    stderr: `setup-storage: ${ctx.root} is ext4 (from ${ctx.file}); imp needs XFS with reflink\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `mountpoint -q ${ctx.directoryPath}/data`,
    `losetup -j ${ctx.file} -n -O NAME`,
    'losetup -f',
    `losetup /dev/loop7777 ${ctx.file}`,
    `mount -o nosuid /dev/loop7777 ${ctx.root}`,
    'losetup -d /dev/loop7777',
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    `umount ${ctx.root}`,
    '',
  ]);
});

test('it uses an XFS already mounted at the storage root as it is', () => {
  const ctx = setupTest();

  mkdirSync(ctx.root);
  createStubBin(ctx.directoryPath, 'mountpoint');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`, IMP_STORAGE_ROOT: ctx.root },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 0,
    stdout: `setup-storage: ${ctx.root} already mounted\n`,
    stderr: '',
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    '',
  ]);
});

test('it never unmounts a filesystem it did not mount when that one cannot reflink', () => {
  const ctx = setupTest();

  mkdirSync(ctx.root);
  createStubBin(ctx.directoryPath, 'mountpoint');
  createStubBin(ctx.directoryPath, 'findmnt', { script: '#!/bin/bash\necho xfs' });
  createStubBin(ctx.directoryPath, 'cp', { script: '#!/bin/bash\nexit 1' });
  createStubBin(ctx.directoryPath, 'umount');

  const result = Bun.spawnSync(['bash', ctx.script], {
    env: { PATH: `${ctx.directoryPath}:${process.env['PATH'] ?? ''}`, IMP_STORAGE_ROOT: ctx.root },
  });

  expect({
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }).toStrictEqual({
    exitCode: 1,
    stdout: `setup-storage: ${ctx.root} already mounted\n`,
    stderr: `setup-storage: ${ctx.root} is XFS without reflink; recreate it with mkfs.xfs -m reflink=1\n`,
  });

  expect(formatStubCalls(readStubCalls(ctx.directoryPath)).split('\n')).toStrictEqual([
    `mountpoint -q ${ctx.root}`,
    `findmnt -n -o FSTYPE --mountpoint ${ctx.root}`,
    expect.toStartWith(`cp --reflink=always ${ctx.root}/.reflink-probe.`),
    '',
  ]);
});
