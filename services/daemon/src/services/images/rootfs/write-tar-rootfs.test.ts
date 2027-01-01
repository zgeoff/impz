import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import type { TarArchiveEntry } from '@impz/shared/test-utils/build-tar-archive';
import { updateEnv } from '@zgeoff/testing';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { ImageLimitError } from './image-limit-error';
import { writeTarRootfs } from './write-tar-rootfs';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-tar-rootfs-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const staged = join(directory, 'artifacts', 'new-op1');

  mkdirSync(staged, { recursive: true });

  const writeTar = (entries: readonly TarArchiveEntry[]) => {
    const path = join(directory, 'root.tar');

    writeFileSync(path, buildTarArchive(entries));

    return path;
  };

  const limits = { maxBytes: 1024 ** 3, maxFiles: 1000 };
  const image = join(staged, 'rootfs.ext4');

  const debugfs = (request: string) =>
    runChecked(['debugfs', '-R', request, image], {}, runCommand);

  // a mkfs.ext4 that leaves a file where it ran, and writes nothing
  const stubMkfs = () => {
    const bin = join(directory, 'bin');
    const marker = join(directory, 'mkfs-ran');

    mkdirSync(bin);
    writeFileSync(join(bin, 'mkfs.ext4'), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(bin, 'mkfs.ext4'), 0o755);
    updateEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);

    return () => existsSync(marker);
  };

  return { directory, staged, writeTar, limits, debugfs, stubMkfs };
}

test('it writes an ext4 image that holds the files of the tar', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const hostname = await ctx.debugfs('cat /etc/hostname');

  expect(hostname).toBe('imp-a\n');
});

test('it leaves only the image in the staged directory', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  expect({
    staged: readdirSync(ctx.staged),
    siblings: readdirSync(join(ctx.directory, 'artifacts')),
  }).toStrictEqual({ staged: ['rootfs.ext4'], siblings: ['new-op1'] });
});

test('it rejects a file that is not a tar and leaves nothing in the staged directory', async () => {
  const ctx = await setupTest();

  const notTar = join(ctx.directory, 'not.tar');

  writeFileSync(notTar, 'plain text');

  const failure = await writeTarRootfs(notTar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  }).catch((error_: unknown) => error_);

  expect(failure).toBeInstanceOf(Error);
  expect(readdirSync(ctx.staged)).toStrictEqual([]);
});

test('it refuses a tar of more bytes than the limit and leaves nothing in the staged directory', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'big', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x'.repeat(10_000) },
  ]);

  const failure = await writeTarRootfs(
    tar,
    ctx.staged,
    { maxBytes: 4096, maxFiles: 1000 },
    { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer },
  ).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('bytes', 4096));
  expect(readdirSync(ctx.staged)).toStrictEqual([]);
});

test('it refuses a tar of more entries than the limit', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'a', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '1' },
    { name: 'b', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '2' },
    { name: 'c', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '3' },
  ]);

  const failure = await writeTarRootfs(
    tar,
    ctx.staged,
    { maxBytes: 1024 ** 3, maxFiles: 2 },
    { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer },
  ).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('files', 2));
});

test('it counts the directories that a name lies in against the entry limit', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'a/b/c/file', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '1' },
  ]);

  const failure = await writeTarRootfs(
    tar,
    ctx.staged,
    { maxBytes: 1024 ** 3, maxFiles: 3 },
    { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer },
  ).catch((error_: unknown) => error_);

  expect(failure).toStrictEqual(new ImageLimitError('files', 3));
});

test('it writes a file whose directory comes after it in the tar, with the directory as the tar gives it', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
    { name: 'etc/', type: 'directory', mode: 0o700, uid: 1000, gid: 1001 },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const stat = await ctx.debugfs('stat /etc');

  expect({
    content: await ctx.debugfs('cat /etc/hostname'),
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ content: 'imp-a\n', mode: '0700', user: '1000' });
});

test('it writes a file in a directory that the tar never makes, and one with a name that is not ASCII', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'usr/lib/café/file', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const content = await ctx.debugfs('cat /usr/lib/café/file');

  expect(content).toBe('x\n');
});

test("it keeps the owner and mode of a hard link's target when the link's header differs", async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'real', type: 'file', mode: 0o4750, uid: 1000, gid: 1001, content: 'x\n' },
    { name: 'alias', type: 'hardlink', mode: 0o644, uid: 0, gid: 0, linkName: 'real' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const stat = await ctx.debugfs('stat /alias');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    group: /Group:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ mode: '04750', user: '1000', group: '1001' });
});

test("it keeps the owner and mode of a hard link's target when the link's own name holds the words that join a link to its target", async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'real', type: 'file', mode: 0o4750, uid: 1000, gid: 1001, content: 'x\n' },
    {
      name: 'alias link to real',
      type: 'hardlink',
      mode: 0o644,
      uid: 0,
      gid: 0,
      linkName: 'real',
    },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const stat = await ctx.debugfs('stat /real');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    group: /Group:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ mode: '04750', user: '1000', group: '1001' });
});

test('it keeps the user attributes of a file, which mke2fs does not read', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    {
      name: 'note',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'x\n',
      xattrs: { 'user.note': new TextEncoder().encode('kept') },
    },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const attribute = await ctx.debugfs('ea_get /note user.note');

  expect(attribute.trim()).toBe('user.note (4) = "kept"');
});

test('it keeps the user attributes that the last entry of a name holds and no earlier one', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    {
      name: 'note',
      type: 'file',
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: 'old\n',
      xattrs: { 'user.old': new TextEncoder().encode('gone') },
    },
    { name: 'note', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'new\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  });

  const attributes = await ctx.debugfs('ea_list /note');

  expect(attributes).not.toContain('user.old');
});

test.each([
  { title: 'a target of 1024 bytes', length: 1024 },
  { title: 'a target of 2048 bytes', length: 2048 },
])('it refuses a symlink with $title before mkfs.ext4 reads the tar', async (row) => {
  const ctx = await setupTest();

  const hasMkfsRun = ctx.stubMkfs();

  const tar = ctx.writeTar([
    {
      name: 'link',
      type: 'symlink',
      mode: 0o777,
      uid: 0,
      gid: 0,
      linkName: 'a'.repeat(row.length),
    },
  ]);

  const failure = await writeTarRootfs(tar, ctx.staged, ctx.limits, {
    run: runCommand,
    spawn: Bun.spawn,
    startTimer: startRealTimer,
  }).catch((error_: unknown) => error_);

  expect(failure).toMatchObject({
    code: 'BAD_REQUEST',
  });

  expect({ hasMkfsRun: hasMkfsRun(), staged: readdirSync(ctx.staged) }).toStrictEqual({
    hasMkfsRun: false,
    staged: [],
  });
});

test('it writes a symlink whose target is one byte short of the length mke2fs overflows on', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'link', type: 'symlink', mode: 0o777, uid: 0, gid: 0, linkName: 'a'.repeat(1023) },
  ]);

  await writeTarRootfs(
    tar,
    ctx.staged,
    { maxBytes: 1024 ** 3, maxFiles: 1000 },
    { run: runCommand, spawn: Bun.spawn, startTimer: startRealTimer },
  );

  const stat = await ctx.debugfs('stat /link');

  expect({
    type: /Type:\s+(?<value>\w+)/v.exec(stat)?.groups?.['value'],
    size: /Size:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ type: 'symlink', size: '1023' });
});
