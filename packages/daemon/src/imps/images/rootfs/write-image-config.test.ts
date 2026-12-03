import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecked } from '../../../platform/process/run-command';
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

  const writeConfig = async (contents: string) => {
    await runChecked(['tar', '-cf', tarPath, '-C', root, '.']);

    const listing = await runChecked(['tar', '-tvv', '--numeric-owner', '-f', tarPath]);

    const counter = createTarUsageCounter();

    for (const line of listing.split('\n').filter((text) => text !== '')) {
      counter.add(line);
    }

    await writeImageConfig({ tarPath, contents, usage: counter.read() });
  };

  const readImageFile = async (path: string) => {
    await writeExt4Image(tarPath, image, { bytes: 64 * 1024 ** 2, inodes: null });

    return runChecked(['debugfs', '-R', `cat ${path}`, image]);
  };

  return { root, writeConfig, readImageFile };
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

  expect(ctx.writeConfig('{"env":["A=1"]}')).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc is a symlink; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});

test('it refuses an image whose etc/imp is a symlink', async () => {
  const ctx = await setupTest();

  mkdirSync(join(ctx.root, 'etc'));
  symlinkSync('../../outside', join(ctx.root, 'etc', 'imp'));

  expect(ctx.writeConfig('{"env":["A=1"]}')).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc/imp is a symlink; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});

test('it refuses an image whose etc is a file', async () => {
  const ctx = await setupTest();

  writeFileSync(join(ctx.root, 'etc'), '');

  expect(ctx.writeConfig('{"env":["A=1"]}')).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      "the image's /etc is not a directory; impd writes /etc/imp/image.json there, so it must be a directory",
  });
});
