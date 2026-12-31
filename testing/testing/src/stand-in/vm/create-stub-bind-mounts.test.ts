import { expect, onTestFinished, test } from 'bun:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStubBindMounts } from './create-stub-bind-mounts';

async function setupTest() {
  const folder = await mkdtemp(join(tmpdir(), 'bind-mounts-'));

  onTestFinished(() => rm(folder, { recursive: true, force: true }));

  const handed: string[] = [];

  const run = createStubBindMounts((argv) => {
    handed.push(argv.join(' '));

    return Promise.resolve({ exitCode: 3, stdout: '', stderr: 'handed on' });
  });

  return { folder, handed, run };
}

test('it shows the bytes of a saved file where impd binds it to read it', async () => {
  const ctx = await setupTest();

  const source = join(ctx.folder, 'disk');
  const view = join(ctx.folder, 'saved-file-reads', 'read-1');
  const target = join(view, 'disk');

  await mkdir(view, { recursive: true });

  await Bun.write(source, 'the disk');
  await Bun.write(target, '');

  const bound = await ctx.run(['mount', '--bind', source, target]);
  const locked = await ctx.run(['mount', '-o', 'remount,bind,ro', target]);
  const freed = await ctx.run(['umount', target]);

  expect({
    exits: [bound, locked, freed].map((result) => result.exitCode),
    text: await Bun.file(target).text(),
    handed: ctx.handed,
  }).toStrictEqual({ exits: [0, 0, 0], text: 'the disk', handed: [] });
});

test.each(['tailscale status', 'mount --bind /a /b', 'umount /b'])(
  'it hands %p on',
  async (command) => {
    const ctx = await setupTest();
    const result = await ctx.run(command.split(' '));

    expect({ exitCode: result.exitCode, handed: ctx.handed }).toStrictEqual({
      exitCode: 3,
      handed: [command],
    });
  },
);
