import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir } from '@zgeoff/testing/fs';
import { createStubZfsMount } from './create-stub-zfs-mount';

function setupTest() {
  const temp = createTempDir('imp-stub-zfs-mount-');
  const datasetPath = join(temp.path, 'dataset');
  const mountPath = join(temp.path, 'mnt');

  mkdirSync(datasetPath);
  mkdirSync(mountPath);
  writeFileSync(join(datasetPath, 'marker'), 'on the dataset');
  createStubZfsMount(temp.path, { dataset: 'tank/imp', directoryPath: datasetPath });

  return { directoryPath: temp.path, datasetPath, mountPath };
}

test('it shows the files of the dataset at the mount point', () => {
  const ctx = setupTest();

  const mount = Bun.spawnSync([
    join(ctx.directoryPath, 'mount'),
    '-t',
    'zfs',
    'tank/imp',
    ctx.mountPath,
  ]);

  expect(mount.exitCode).toBe(0);
  expect(readFileSync(join(ctx.mountPath, 'marker'), 'utf8')).toBe('on the dataset');
});

test('it leaves an empty mount point, and the files on the dataset, after an unmount', () => {
  const ctx = setupTest();

  Bun.spawnSync([join(ctx.directoryPath, 'mount'), '-t', 'zfs', 'tank/imp', ctx.mountPath]);

  const unmount = Bun.spawnSync([join(ctx.directoryPath, 'umount'), ctx.mountPath]);

  expect(unmount.exitCode).toBe(0);
  expect(readdirSync(ctx.mountPath)).toStrictEqual([]);
  expect(readdirSync(ctx.datasetPath)).toStrictEqual(['marker']);
});

test('it fails to mount another dataset', () => {
  const ctx = setupTest();

  const mount = Bun.spawnSync([
    join(ctx.directoryPath, 'mount'),
    '-t',
    'zfs',
    'pool/other',
    ctx.mountPath,
  ]);

  expect({ exitCode: mount.exitCode, stderr: mount.stderr.toString() }).toStrictEqual({
    exitCode: 1,
    stderr: "filesystem 'pool/other' cannot be mounted: No such file or directory\n",
  });
});
