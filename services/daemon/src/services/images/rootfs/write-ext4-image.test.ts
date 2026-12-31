import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import { updateEnv } from '@zgeoff/testing';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { runChecked } from '../../../platform/process/run-checked';
import { writeExt4Image } from './write-ext4-image';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'imp-write-ext4-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const tarPath = join(directory, 'root.tar');
  const image = join(directory, 'rootfs.ext4');

  // a mkfs.ext4 that records its arguments and writes nothing
  const recordMkfs = () => {
    const bin = join(directory, 'bin');
    const record = join(directory, 'argv');

    mkdirSync(bin);
    writeFileSync(join(bin, 'mkfs.ext4'), `#!/bin/sh\nprintf '%s\\n' "$LC_ALL" "$@" > ${record}\n`);
    chmodSync(join(bin, 'mkfs.ext4'), 0o755);
    updateEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);

    return () => readFileSync(record, 'utf8').trim().split('\n');
  };

  const debugfs = (request: string) =>
    runChecked(['debugfs', '-R', request, image], {}, runCommand);

  return { tarPath, image, recordMkfs, debugfs };
}

test('it sizes the image file and writes it from the tar with the root label', async () => {
  const ctx = await setupTest();

  const readArgv = ctx.recordMkfs();

  writeFileSync(ctx.tarPath, buildTarArchive([]));

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 4 * 1024 ** 2, inodes: 50_000 },
    { run: runCommand },
  );

  expect({ argv: readArgv(), bytes: statSync(ctx.image).size }).toStrictEqual({
    argv: ['C.UTF-8', '-q', '-F', '-L', 'imp-root', '-N', '50000', '-d', ctx.tarPath, ctx.image],
    bytes: 4 * 1024 ** 2,
  });
});

test('it leaves the inode count to mkfs when the plan sets none', async () => {
  const ctx = await setupTest();

  const readArgv = ctx.recordMkfs();

  writeFileSync(ctx.tarPath, buildTarArchive([]));

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 4 * 1024 ** 2, inodes: null },
    { run: runCommand },
  );

  expect(readArgv()).toStrictEqual([
    'C.UTF-8',
    '-q',
    '-F',
    '-L',
    'imp-root',
    '-d',
    ctx.tarPath,
    ctx.image,
  ]);
});

test('it keeps what the tar says of a file: its setuid bit, owner, group and file capability', async () => {
  const ctx = await setupTest();

  // a revision 2 value of 20 bytes, the effective flag, and CAP_NET_BIND_SERVICE permitted
  const capability = new Uint8Array([
    1,
    0,
    0,
    2,
    0,
    4,
    0,
    0,
    ...Array.from({ length: 12 }, () => 0),
  ]);

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([
      { name: 'bin/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
      {
        name: 'bin/tool',
        type: 'file',
        mode: 0o4750,
        uid: 1000,
        gid: 1001,
        content: 'tool\n',
        xattrs: { 'security.capability': capability },
      },
    ]),
  );

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    { run: runCommand },
  );

  const stat = await ctx.debugfs('stat /bin/tool');
  const value = await ctx.debugfs('ea_get -x /bin/tool security.capability');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    group: /Group:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    capability: value.trim().replaceAll(/\s+/gv, ' '),
  }).toStrictEqual({
    mode: '04750',
    user: '1000',
    group: '1001',
    capability:
      'security.capability (20) = 01 00 00 02 00 04 00 00 00 00 00 00 00 00 00 00 00 00 00 00',
  });
});

test('it sets the user attributes that the fixes name, whatever their name and bytes', async () => {
  const ctx = await setupTest();

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([
      { name: 'my "note"', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x\n' },
    ]),
  );

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    {
      run: runCommand,
      fixes: {
        linkFixes: [],
        attributeFixes: [
          {
            path: 'my "note"',
            attributes: [
              { name: 'user.kept note', value: new Uint8Array([0x6b, 0x0a, 0x00, 0xff]) },
              { name: 'user.second', value: new TextEncoder().encode('two') },
            ],
          },
        ],
      },
    },
  );

  const [first, second] = await Promise.all([
    ctx.debugfs('ea_get -x "/my ""note""" "user.kept note"'),
    ctx.debugfs('ea_get "/my ""note""" user.second'),
  ]);

  expect({ first: first.trim().replaceAll(/\s+/gv, ' '), second: second.trim() }).toStrictEqual({
    first: 'user.kept note (4) = 6b 0a 00 ff',
    second: 'user.second (3) = "two"',
  });
});

test('it refuses to set a user attribute whose name has a newline', async () => {
  const ctx = await setupTest();

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([{ name: 'note', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x\n' }]),
  );

  await expect(
    writeExt4Image(
      ctx.tarPath,
      ctx.image,
      { bytes: 64 * 1024 ** 2, inodes: null },
      {
        run: runCommand,
        fixes: {
          linkFixes: [],
          attributeFixes: [
            { path: 'note', attributes: [{ name: 'user.a\nb', value: new Uint8Array([1]) }] },
          ],
        },
      },
    ),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test("it gives a hard link's file the owner and mode that the fix names", async () => {
  const ctx = await setupTest();

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([
      { name: 'real', type: 'file', mode: 0o4750, uid: 1000, gid: 1001, content: 'x\n' },
      { name: 'my "hard" link', type: 'hardlink', mode: 0o644, uid: 0, gid: 0, linkName: 'real' },
    ]),
  );

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    {
      run: runCommand,
      fixes: {
        linkFixes: [{ path: 'my "hard" link', mode: 0o10_4750, uid: 1000, gid: 1001 }],
        attributeFixes: [],
      },
    },
  );

  const stat = await ctx.debugfs('stat /real');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    group: /Group:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ mode: '04750', user: '1000', group: '1001' });
});

test('it refuses to restore a hard link whose name has a newline', async () => {
  const ctx = await setupTest();

  writeFileSync(ctx.tarPath, buildTarArchive([]));

  await expect(
    writeExt4Image(
      ctx.tarPath,
      ctx.image,
      { bytes: 64 * 1024 ** 2, inodes: null },
      {
        run: runCommand,
        fixes: {
          linkFixes: [{ path: 'a\nb', mode: 0o10_0644, uid: 0, gid: 0 }],
          attributeFixes: [],
        },
      },
    ),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it keeps a symlink, a hard link and a device node', async () => {
  const ctx = await setupTest();

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([
      { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
      { name: 'dev/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
      { name: 'etc/real', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x\n' },
      { name: 'etc/soft', type: 'symlink', mode: 0o777, uid: 0, gid: 0, linkName: 'real' },
      { name: 'etc/hard', type: 'hardlink', mode: 0o644, uid: 0, gid: 0, linkName: 'etc/real' },
      { name: 'dev/null', type: 'chardev', mode: 0o666, uid: 0, gid: 0, major: 1, minor: 3 },
    ]),
  );

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    { run: runCommand },
  );

  const [soft, real, hard, device] = await Promise.all([
    ctx.debugfs('stat /etc/soft'),
    ctx.debugfs('stat /etc/real'),
    ctx.debugfs('stat /etc/hard'),
    ctx.debugfs('stat /dev/null'),
  ]);

  expect({
    soft: /Type:\s+(?<value>\w+)/v.exec(soft)?.groups?.['value'],
    realLinks: /Links:\s+(?<value>\d+)/v.exec(real)?.groups?.['value'],
    hardInode:
      /Inode:\s+(?<value>\d+)/v.exec(hard)?.groups?.['value'] ===
      /Inode:\s+(?<value>\d+)/v.exec(real)?.groups?.['value'],
    device: /Type:\s+(?<value>\w+)/v.exec(device)?.groups?.['value'],
    deviceNumbers: /Device major\/minor number:\s+(?<value>\S+)/v.exec(device)?.groups?.['value'],
  }).toStrictEqual({
    soft: 'symlink',
    realLinks: '2',
    hardInode: true,
    device: 'character',
    deviceNumbers: '01:03',
  });
});

test('it writes a journaled ext4 with the root label that keeps resize_inode', async () => {
  const ctx = await setupTest();

  writeFileSync(ctx.tarPath, buildTarArchive([]));

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    { run: runCommand },
  );

  const header = await runChecked(['dumpe2fs', '-h', ctx.image], {}, runCommand);

  expect({
    label: /Filesystem volume name:\s+(?<value>\S+)/v.exec(header)?.groups?.['value'],
    features: /Filesystem features:\s+(?<value>.*)/v.exec(header)?.groups?.['value']?.split(/\s+/v),
  }).toStrictEqual({
    label: 'imp-root',
    features: expect.arrayContaining(['has_journal', 'resize_inode', 'ext_attr']),
  });
});

test('it writes a tar whose link target is not ASCII when impd runs in the C locale', async () => {
  const ctx = await setupTest();

  updateEnv('LC_ALL', 'C');
  updateEnv('LANG', 'C');

  writeFileSync(
    ctx.tarPath,
    buildTarArchive([
      { name: 'usr/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
      { name: 'usr/link', type: 'symlink', mode: 0o777, uid: 0, gid: 0, linkName: 'café' },
    ]),
  );

  await writeExt4Image(
    ctx.tarPath,
    ctx.image,
    { bytes: 64 * 1024 ** 2, inodes: null },
    { run: runCommand },
  );

  const target = await ctx.debugfs('stat /usr/link');

  expect(target).toContain('café');
});

test('it runs truncate and mkfs.ext4 through the runner it is passed', async () => {
  const commands: (readonly string[])[] = [];

  const run: CommandRunner = (argv) => {
    commands.push(argv);

    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '' });
  };

  await writeExt4Image(
    '/stage/root.tar',
    '/stage/rootfs.ext4',
    { bytes: 8192, inodes: null },
    { run },
  );

  expect(commands).toStrictEqual([
    ['truncate', '-s', '8192', '/stage/rootfs.ext4'],
    ['mkfs.ext4', '-q', '-F', '-L', 'imp-root', '-d', '/stage/root.tar', '/stage/rootfs.ext4'],
  ]);
});
