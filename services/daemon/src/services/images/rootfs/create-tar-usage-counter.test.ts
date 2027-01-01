import { expect, onTestFinished, test } from 'bun:test';
import {
  closeSync,
  ftruncateSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import type { TarArchiveEntry } from '@impz/shared/test-utils/build-tar-archive';
import { createTarHeaderScanner } from './create-tar-header-scanner';
import { createTarUsageCounter } from './create-tar-usage-counter';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-usage-counter-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tarPath = join(directory, 'a.tar');

  // what tar lists of the archive and what its headers say, as impd reads them as they stream
  const readUsage = async () => {
    const listing = await runChecked(
      ['tar', '-tvvR', '--numeric-owner', '--quoting-style=c', '-f', tarPath],
      {},
      runCommand,
    );

    const scanner = createTarHeaderScanner();
    const counter = createTarUsageCounter(scanner.findEntry);

    scanner.add(readFileSync(tarPath));

    for (const line of listing.split('\n').filter((text) => text !== '')) {
      counter.add(line);
    }

    return counter.read();
  };

  const writeEntries = (entries: readonly TarArchiveEntry[]) => {
    writeFileSync(tarPath, buildTarArchive(entries));
  };

  // a file of 64 MiB with 3 bytes in each of three blocks, the rest holes
  const writeSparseFile = () => {
    const path = join(directory, 'sparse');
    const fd = openSync(path, 'w');

    ftruncateSync(fd, 64 * 1024 ** 2);

    for (const offset of [0, 4096 * 5 + 100, 40 * 1024 ** 2]) {
      writeSync(fd, new TextEncoder().encode('abc'), 0, 3, offset);
    }

    closeSync(fd);

    return path;
  };

  return { directory, tarPath, readUsage, writeEntries, writeSparseFile };
}

test('#createTarUsageCounter counts a block and an inode for each entry, hard links included', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rw-r--r-- 0/0 10 2026-12-03 20:03 "a"');
  counter.add('block 2: hrw-r--r-- 0/0 0 2026-12-03 20:03 "b" link to "a"');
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
    attributeFixes: [],
  });
});

test('#createTarUsageCounter counts a sparse file at its full length for the limit and at the data its tar holds for the size', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rw-r--r-- 0/0 2147483648 2026-12-03 20:03 "sparse"');
  counter.add('block 9: ** Block of NULs **');

  expect(counter.read()).toMatchObject({ bytes: 2 * 1024 ** 3, allocatedBytes: 4096, inodes: 1 });
});

test('#createTarUsageCounter counts an entry that no end of the archive has closed at its full length', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rw-r--r-- 0/0 10000 2026-12-03 20:03 "last"');

  expect(counter.read()).toMatchObject({ bytes: 12_288, allocatedBytes: 12_288 });
});

test('#createTarUsageCounter reports etc and etc/imp as the last entry of each name left them', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: drwxr-xr-x 0/0 0 2026-12-03 20:03 "./etc/"');
  counter.add('block 1: lrwxrwxrwx 0/0 0 2026-12-03 20:03 "etc/imp" -> "../elsewhere"');

  expect(counter.read()).toMatchObject({ etc: 'directory', etcImp: 'symlink' });
});

test('#createTarUsageCounter knows a directory that a name with a leading slash makes', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: drwx------ 0/0 0 2026-12-03 20:03 "/etc/"');
  counter.add('block 1: -rw-r--r-- 0/0 1 2026-12-03 20:03 "/etc/hostname"');

  expect(counter.read()).toMatchObject({ etc: 'directory', implicitDirectories: [] });
});

test('#createTarUsageCounter reports the config file of the image as a directory when the tar makes one', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: drwxr-xr-x 0/0 0 2026-12-03 20:03 "etc/imp/image.json/"');

  expect(counter.read()).toMatchObject({ imageConfig: 'directory' });
});

test('#createTarUsageCounter makes an entry for each directory that a name lies in and no entry made before it', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rw-r--r-- 0/0 1 2026-12-03 20:03 "usr/lib/x"');
  counter.add('block 2: -rw-r--r-- 0/0 1 2026-12-03 20:03 "usr/lib/y"');
  counter.add('block 4: drwx------ 0/0 0 2026-12-03 20:03 "usr/"');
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
    attributeFixes: [],
  });
});

test('#createTarUsageCounter reports etc as a directory when only a name below it makes it', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rw-r--r-- 0/0 1 2026-12-03 20:03 "etc/imp/other"');

  expect(counter.read()).toMatchObject({
    etc: 'directory',
    etcImp: 'directory',
    implicitDirectories: ['etc', 'etc/imp'],
  });
});

test('#createTarUsageCounter keeps the owner and mode of the file that a hard link points at', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 "bin/tool"');
  counter.add('block 2: hrw-r--r-- 0/0 0 2026-12-03 20:03 "bin/alias" link to "bin/tool"');

  expect(counter.read().linkFixes).toStrictEqual([
    { path: 'bin/alias', mode: 0o10_4750, uid: 1000, gid: 1001 },
  ]);
});

test('#createTarUsageCounter keeps no fix for a hard link that agrees with its target', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 "bin/tool"');
  counter.add('block 2: hrwsr-x--- 1000/1001 0 2026-12-03 20:03 "bin/alias" link to "bin/tool"');

  expect(counter.read().linkFixes).toStrictEqual([]);
});

test('#createTarUsageCounter follows a hard link to a hard link back to the first file', () => {
  const counter = createTarUsageCounter(() => null);

  counter.add('block 0: -rwsr-x--- 1000/1001 5 2026-12-03 20:03 "tool"');
  counter.add('block 2: hrwsr-x--- 1000/1001 0 2026-12-03 20:03 "one" link to "tool"');
  counter.add('block 3: hrw-r--r-- 0/0 0 2026-12-03 20:03 "two" link to "one"');

  expect(counter.read().linkFixes).toStrictEqual([
    { path: 'two', mode: 0o10_4750, uid: 1000, gid: 1001 },
  ]);
});

test('#createTarUsageCounter refuses a line it cannot read', () => {
  const counter = createTarUsageCounter(() => null);

  expect(counter.add('tar: something odd')).toMatchObject({ code: 'BAD_REQUEST' });
});

test.each([
  { title: 'a PAX 1.0 sparse file', args: ['--format=posix', '--sparse'] },
  { title: 'a PAX 0.1 sparse file', args: ['--format=posix', '--sparse', '--sparse-version=0.1'] },
  { title: 'an old GNU sparse file', args: ['--format=gnu', '--sparse'] },
])('#createTarUsageCounter counts $title at the bytes du counts for the file', async (row) => {
  const ctx = await setupTest();

  const file = ctx.writeSparseFile();

  await runChecked(
    ['tar', ...row.args, '-cf', ctx.tarPath, '-C', ctx.directory, 'sparse'],
    {},
    runCommand,
  );

  const usage = await ctx.readUsage();
  const du = await runChecked(['du', '-s', '-B1', file], {}, runCommand);

  expect({ allocatedBytes: usage.allocatedBytes, bytes: usage.bytes }).toStrictEqual({
    allocatedBytes: Number(du.split('\t')[0]),
    bytes: 64 * 1024 ** 2,
  });
});

test('#createTarUsageCounter keeps the user attributes of the last entry of each name', async () => {
  const ctx = await setupTest();

  ctx.writeEntries([
    {
      name: 'a',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'x',
      xattrs: { 'user.one': new TextEncoder().encode('1') },
    },
    { name: 'a', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'y' },
    {
      name: 'b',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'z',
      xattrs: {
        'user.two': new TextEncoder().encode('2'),
        'security.capability': new Uint8Array([1]),
      },
    },
    { name: 'c', type: 'hardlink', mode: 0o644, uid: 0, gid: 0, linkName: 'b' },
  ]);

  const usage = await ctx.readUsage();

  expect(usage.attributeFixes).toStrictEqual([
    { path: 'b', attributes: [{ name: 'user.two', value: new TextEncoder().encode('2') }] },
  ]);
});

test('#createTarUsageCounter keeps the link fix of a hard link whose own name holds the words that join a link to its target', async () => {
  const ctx = await setupTest();

  ctx.writeEntries([
    { name: 'real', type: 'file', mode: 0o4750, uid: 1000, gid: 1001, content: 'x' },
    {
      name: 'alias link to real',
      type: 'hardlink',
      mode: 0o644,
      uid: 0,
      gid: 0,
      linkName: 'real',
    },
  ]);

  const usage = await ctx.readUsage();

  expect(usage.linkFixes).toStrictEqual([
    { path: 'alias link to real', mode: 0o10_4750, uid: 1000, gid: 1001 },
  ]);
});
