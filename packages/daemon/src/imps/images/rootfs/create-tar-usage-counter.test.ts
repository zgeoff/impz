import { expect, test } from 'bun:test';
import { createTarUsageCounter } from './create-tar-usage-counter';

test('#createTarUsageCounter counts a block and an inode for each entry, hard links included', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rw-r--r-- 0/0 10 2026-12-03 20:03 a');
  counter.add('block 2: hrw-r--r-- 0/0 0 2026-12-03 20:03 b link to a');
  counter.add('block 3: ** Block of NULs **');

  expect(counter.read()).toStrictEqual({
    bytes: 8192,
    allocatedBytes: 8192,
    inodes: 2,
    etc: 'missing',
    etcImp: 'missing',
    imageConfig: 'missing',
    implicitDirectories: [],
    linkFixes: [],
  });
});

test('#createTarUsageCounter counts a sparse file at its full length for the limit and at the data its tar holds for the size', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rw-r--r-- 0/0 2147483648 2026-12-03 20:03 sparse');
  counter.add('block 9: ** Block of NULs **');

  expect(counter.read()).toMatchObject({ bytes: 2 * 1024 ** 3, allocatedBytes: 4096, inodes: 1 });
});

test('#createTarUsageCounter counts an entry that no end of the archive has closed at its full length', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rw-r--r-- 0/0 10000 2026-12-03 20:03 last');

  expect(counter.read()).toMatchObject({ bytes: 12_288, allocatedBytes: 12_288 });
});

test('#createTarUsageCounter reports etc and etc/imp as the last entry of each name left them', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: drwxr-xr-x 0/0 0 2026-12-03 20:03 ./etc/');
  counter.add('block 1: lrwxrwxrwx 0/0 0 2026-12-03 20:03 etc/imp -> ../elsewhere');

  expect(counter.read()).toMatchObject({ etc: 'directory', etcImp: 'symlink' });
});

test('#createTarUsageCounter knows a directory that a name with a leading slash makes', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: drwx------ 0/0 0 2026-12-03 20:03 /etc/');
  counter.add('block 1: -rw-r--r-- 0/0 1 2026-12-03 20:03 /etc/hostname');

  expect(counter.read()).toMatchObject({ etc: 'directory', implicitDirectories: [] });
});

test('#createTarUsageCounter reports the config file of the image as a directory when the tar makes one', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: drwxr-xr-x 0/0 0 2026-12-03 20:03 etc/imp/image.json/');

  expect(counter.read()).toMatchObject({ imageConfig: 'directory' });
});

test('#createTarUsageCounter makes an entry for each directory that a name lies in and no entry made before it', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rw-r--r-- 0/0 1 2026-12-03 20:03 usr/lib/x');
  counter.add('block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 usr/lib/y');
  counter.add('block 4: drwx------ 0/0 0 2026-12-03 20:03 usr/');
  counter.add('block 5: ** Block of NULs **');

  expect(counter.read()).toStrictEqual({
    bytes: 5 * 4096,
    allocatedBytes: 5 * 4096,
    inodes: 5,
    etc: 'missing',
    etcImp: 'missing',
    imageConfig: 'missing',
    implicitDirectories: ['usr', 'usr/lib'],
    linkFixes: [],
  });
});

test('#createTarUsageCounter reports etc as a directory when only a name below it makes it', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rw-r--r-- 0/0 1 2026-12-03 20:03 etc/imp/other');

  expect(counter.read()).toMatchObject({
    etc: 'directory',
    etcImp: 'directory',
    implicitDirectories: ['etc', 'etc/imp'],
  });
});

test('#createTarUsageCounter keeps the owner and mode of the file that a hard link points at', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 bin/tool');
  counter.add('block 2: hrw-r--r-- 0/0 0 2026-12-03 20:03 bin/alias link to bin/tool');

  expect(counter.read().linkFixes).toStrictEqual([
    { path: 'bin/alias', mode: 0o10_4750, uid: 1000, gid: 1001 },
  ]);
});

test('#createTarUsageCounter keeps no fix for a hard link that agrees with its target', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 bin/tool');
  counter.add('block 2: hrwsr-x--- 1000/1001 0 2026-12-03 20:03 bin/alias link to bin/tool');

  expect(counter.read().linkFixes).toStrictEqual([]);
});

test('#createTarUsageCounter follows a hard link to a hard link back to the first file', () => {
  const counter = createTarUsageCounter();

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 tool');
  counter.add('block 2: hrwsr-x--- 1000/1001 0 2026-12-03 20:03 one link to tool');
  counter.add('block 3: hrw-r--r-- 0/0 0 2026-12-03 20:03 two link to one');

  expect(counter.read().linkFixes).toStrictEqual([
    { path: 'two', mode: 0o10_4750, uid: 1000, gid: 1001 },
  ]);
});

test('#createTarUsageCounter refuses a line it cannot read', () => {
  const counter = createTarUsageCounter();

  expect(() => counter.add('tar: something odd')).toThrow();
});
