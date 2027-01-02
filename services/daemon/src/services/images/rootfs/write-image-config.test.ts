import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildTarArchive } from '@impz/shared/test-utils/build-tar-archive';
import type { TarArchiveEntry } from '@impz/shared/test-utils/build-tar-archive';
import { createTarHeaderScanner } from './create-tar-header-scanner';
import { createTarUsageCounter } from './create-tar-usage-counter';
import { writeExt4Image } from './write-ext4-image';
import { writeImageConfig } from './write-image-config';

async function setupTest() {
  const base = await mkdtemp(join(tmpdir(), 'imp-image-config-'));

  onTestFinished(() => rm(base, { recursive: true, force: true }));

  const root = join(base, 'root');
  const tarPath = join(base, 'root.tar');
  const image = join(base, 'rootfs.ext4');

  mkdirSync(root);

  const writeConfigToTar = async (contents: string) => {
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

    return writeImageConfig({ run: runCommand, tarPath, contents, usage: counter.read() });
  };

  const writeConfig = async (contents: string) => {
    await runChecked(['tar', '-cf', tarPath, '-C', root, '.'], {}, runCommand);

    return writeConfigToTar(contents);
  };

  const writeConfigAfter = async (entries: readonly TarArchiveEntry[], contents: string) => {
    writeFileSync(tarPath, buildTarArchive(entries));

    await writeConfigToTar(contents);
  };

  const readImageFile = async (path: string) => {
    await writeExt4Image(
      tarPath,
      image,
      { bytes: 64 * 1024 ** 2, inodes: null },
      { run: runCommand },
    );

    return runChecked(['debugfs', '-R', `cat ${path}`, image], {}, runCommand);
  };

  const debugfs = (request: string) =>
    runChecked(['debugfs', '-R', request, image], {}, runCommand);

  return { root, writeConfig, writeConfigAfter, readImageFile, debugfs };
}

test('it makes etc/imp and the file in a tree that has neither', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.root, 'hello'), 'hi\n');

  await ctx.writeConfig('{"env":["A=1"]}');

  const content = await ctx.readImageFile('/etc/imp/image.json');

  expect(content).toBe('{"env":["A=1"]}');
});

test('it makes etc/imp when the tree has etc only', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc'));
  writeFileSync(join(ctx.root, 'etc', 'hostname'), 'imp\n');

  await ctx.writeConfig('{"env":["A=1"]}');

  const content = await ctx.readImageFile('/etc/imp/image.json');

  expect(content).toBe('{"env":["A=1"]}');
});

test("it replaces the image's own image.json", async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc', 'imp'), { recursive: true });
  writeFileSync(join(ctx.root, 'etc', 'imp', 'image.json'), '{"old":true}');

  await ctx.writeConfig('{"env":["A=1"]}');

  const content = await ctx.readImageFile('/etc/imp/image.json');

  expect(content).toBe('{"env":["A=1"]}');
});

test('it replaces an image.json that is a link with a file', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc', 'imp'), { recursive: true });
  symlinkSync('/etc/passwd', join(ctx.root, 'etc', 'imp', 'image.json'));

  await ctx.writeConfig('{"env":["A=1"]}');

  const content = await ctx.readImageFile('/etc/imp/image.json');

  expect(content).toBe('{"env":["A=1"]}');
});

test('it refuses an image whose etc is a symlink', async () => {
  const ctx = await setupTest();

  symlinkSync('/tmp', join(ctx.root, 'etc'));

  await expect(ctx.writeConfig('{"env":["A=1"]}')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc is a symlink; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});

test('it refuses an image whose etc/imp is a symlink', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc'));
  symlinkSync('../../outside', join(ctx.root, 'etc', 'imp'));

  await expect(ctx.writeConfig('{"env":["A=1"]}')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc/imp is a symlink; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});

test('it refuses an image whose etc is a file', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.root, 'etc'), '');

  await expect(ctx.writeConfig('{"env":["A=1"]}')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc is not a directory; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});

test('it refuses an image whose image.json is a directory', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc', 'imp', 'image.json'), { recursive: true });

  await expect(ctx.writeConfig('{"env":["A=1"]}')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc/imp/image.json is a directory; impd writes its config there, so it must be a file or absent",
  });
});

test('it keeps the mode of an etc that the tar names with a leading slash', async () => {
  const ctx = await setupTest();

  await ctx.writeConfigAfter(
    [{ name: '/etc/', type: 'directory', mode: 0o700, uid: 1000, gid: 1001 }],
    '{"env":["A=1"]}',
  );

  await ctx.readImageFile('/etc/imp/image.json');

  const stat = await ctx.debugfs('stat /etc');

  expect({
    mode: /Mode:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
    user: /User:\s+(?<value>\d+)/v.exec(stat)?.groups?.['value'],
  }).toStrictEqual({ mode: '0700', user: '1000' });
});
