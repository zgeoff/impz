import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecked } from '../../../platform/process/run-command';
import { writeTarRootfs } from './write-tar-rootfs';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-tar-rootfs-test-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  const staged = join(directory, 'artifacts', 'new-op1');

  mkdirSync(staged, { recursive: true });

  const createTar = async (files: Readonly<Record<string, string>>) => {
    const tree = join(directory, 'tree');

    mkdirSync(join(tree, 'etc'), { recursive: true });

    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(tree, name), content);
    }

    const path = join(directory, 'root.tar');

    await runChecked(['tar', '-cf', path, '-C', tree, '.']);

    return path;
  };

  return { directory, staged, createTar };
}

test('it writes an ext4 image that holds the files of the tar', async () => {
  const ctx = await setupTest();
  const tar = await ctx.createTar({ 'etc/hostname': 'imp-a\n' });

  await writeTarRootfs(tar, ctx.staged);

  const content = await runChecked([
    'debugfs',
    '-R',
    'cat /etc/hostname',
    join(ctx.staged, 'rootfs.ext4'),
  ]);

  expect(content).toBe('imp-a\n');
});

test('it leaves only the image in the staged directory and no work directory beside it', async () => {
  const ctx = await setupTest();
  const tar = await ctx.createTar({ 'etc/hostname': 'imp-a\n' });

  await writeTarRootfs(tar, ctx.staged);

  expect({
    staged: readdirSync(ctx.staged),
    siblings: readdirSync(join(ctx.directory, 'artifacts')),
  }).toStrictEqual({ staged: ['rootfs.ext4'], siblings: ['new-op1'] });
});

test('it rejects a file that is not a tar and leaves no work directory', async () => {
  const ctx = await setupTest();

  const notTar = join(ctx.directory, 'not.tar');

  writeFileSync(notTar, 'plain text');

  await expect(writeTarRootfs(notTar, ctx.staged)).rejects.toThrow();

  expect(existsSync(join(ctx.staged, 'rootfs.ext4'))).toBe(false);
  expect(readdirSync(join(ctx.directory, 'artifacts'))).toStrictEqual(['new-op1']);
});
