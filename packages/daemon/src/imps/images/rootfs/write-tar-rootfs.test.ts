import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecked } from '../../../platform/process/run-command';
import { buildTarArchive } from '../../../test-utils/imps/build-tar-archive';
import type { TarArchiveEntry } from '../../../test-utils/imps/build-tar-archive';
import { ImageLimitError } from '../build/image-limit-error';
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
  const debugfs = (request: string) => runChecked(['debugfs', '-R', request, image]);

  return { directory, staged, writeTar, limits, debugfs };
}

test('it writes an ext4 image that holds the files of the tar', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits);

  const hostname = await ctx.debugfs('cat /etc/hostname');

  expect(hostname).toBe('imp-a\n');
});

test('it leaves only the image in the staged directory', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/', type: 'directory', mode: 0o755, uid: 0, gid: 0 },
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits);

  expect({
    staged: readdirSync(ctx.staged),
    siblings: readdirSync(join(ctx.directory, 'artifacts')),
  }).toStrictEqual({ staged: ['rootfs.ext4'], siblings: ['new-op1'] });
});

test('it rejects a file that is not a tar and leaves nothing in the staged directory', async () => {
  const ctx = await setupTest();

  const notTar = join(ctx.directory, 'not.tar');

  writeFileSync(notTar, 'plain text');

  expect(writeTarRootfs(notTar, ctx.staged, ctx.limits)).rejects.toThrow();
  expect(readdirSync(ctx.staged)).toStrictEqual([]);
});

test('it refuses a tar of more bytes than the limit and leaves nothing in the staged directory', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'big', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'x'.repeat(10_000) },
  ]);

  expect(writeTarRootfs(tar, ctx.staged, { maxBytes: 4096, maxFiles: 1000 })).rejects.toThrow(
    ImageLimitError,
  );

  expect(readdirSync(ctx.staged)).toStrictEqual([]);
});

test('it refuses a tar of more entries than the limit', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'a', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '1' },
    { name: 'b', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '2' },
    { name: 'c', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '3' },
  ]);

  expect(writeTarRootfs(tar, ctx.staged, { maxBytes: 1024 ** 3, maxFiles: 2 })).rejects.toThrow(
    ImageLimitError,
  );
});

test('it counts the directories that a name lies in against the entry limit', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'a/b/c/file', type: 'file', mode: 0o644, uid: 0, gid: 0, content: '1' },
  ]);

  expect(writeTarRootfs(tar, ctx.staged, { maxBytes: 1024 ** 3, maxFiles: 3 })).rejects.toThrow(
    ImageLimitError,
  );
});

test('it writes a file whose directory comes after it in the tar, with the directory as the tar gives it', async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'etc/hostname', type: 'file', mode: 0o644, uid: 0, gid: 0, content: 'imp-a\n' },
    { name: 'etc/', type: 'directory', mode: 0o700, uid: 1000, gid: 1001 },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits);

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

  await writeTarRootfs(tar, ctx.staged, ctx.limits);

  const content = await ctx.debugfs('cat /usr/lib/café/file');

  expect(content).toBe('x\n');
});

test("it keeps the owner and mode of a hard link's target when the link's header differs", async () => {
  const ctx = await setupTest();

  const tar = ctx.writeTar([
    { name: 'real', type: 'file', mode: 0o4750, uid: 1000, gid: 1001, content: 'x\n' },
    { name: 'alias', type: 'hardlink', mode: 0o644, uid: 0, gid: 0, linkName: 'real' },
  ]);

  await writeTarRootfs(tar, ctx.staged, ctx.limits);

  const stat = await ctx.debugfs('stat /alias');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    group: /Group:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ mode: '04750', user: '1000', group: '1001' });
});
