import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildImagePaths, buildMockNewImage, createImage } from '@impz/daemon/test-utils';
import { writeHostConfig } from '../config/read-host-config';
import { runCLIInProcess } from '../test-utils/run-cli-in-process';
import { startImpdHost } from '../test-utils/start-impd-host';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'imp-cli-explain-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const box = await startImpdHost(stack, { env: {} });

  const image = buildMockNewImage({ name: 'base', sizeBytes: 6 });

  await Bun.write(buildImagePaths(box.dataDir, image.digest).rootfs, 'rootfs');

  await createImage(box.db, image);

  writeHostConfig(
    { HOME: directory, XDG_CONFIG_HOME: directory },
    { current: 'box', hosts: { box: { url: box.url, token: box.rootToken } } },
  );

  const env = { HOME: directory, XDG_CONFIG_HOME: directory };

  // the host config a CLI run reads, with a token in place of the root one
  const useToken = (token: string) => {
    writeHostConfig(env, {
      current: 'box',
      hosts: { box: { url: box.url, token } },
    });
  };

  return { box, env, useToken };
}

test('it shows a new imp’s first boot as cold, not restored', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: 'name        web\nstate       running\nlast boot   cold boot\n',
    stderr: '',
    code: 0,
  });
});

test('it shows a woken imp’s last boot as restored from memory', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });
  await ctx.box.client.imps.wake({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: 'name        web\nstate       running\nlast boot   restored from memory\n',
    stderr: '',
    code: 0,
  });
});

test('it shows the last boot of a sleeping imp', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });
  await ctx.box.client.imps.wake({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: 'name        web\nstate       sleeping\nlast boot   restored from memory\n',
    stderr: '',
    code: 0,
  });
});

test('it shows a failed memory load as a fallback, with its detail and time', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });

  ctx.box.fake.queue('load', 'fail');

  await ctx.box.client.imps.wake({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      /^name {8}web\nstate {7}running\nlast boot {3}cold boot: wake failed: load failed\nfallback {4}load-failed\ndetail {6}wake failed: load failed\noom kill {4}no\nat {10}\d{4}-\d\d-\d\dT[\d:.]+Z\nmemory kept no\n$/u,
    ),
    stderr: '',
    code: 0,
  });
});

test('it prints --json with the fallback as the API sends it', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });
  await ctx.box.client.imps.sleep({ name: 'web' });

  ctx.box.fake.queue('load', 'fail');

  await ctx.box.client.imps.wake({ name: 'web' });

  const shown = await runCLIInProcess({
    args: ['explain', 'web', '--json'],
    env: ctx.env,
  });

  const stdout: unknown = JSON.parse(shown.stdout);

  expect({ ...shown, stdout }).toStrictEqual({
    stdout: {
      name: 'web',
      state: 'running',
      lastBoot: { cause: 'cold', reason: 'wake failed: load failed' },
      fallback: {
        reason: {
          code: 'load-failed',
          detail: 'wake failed: load failed',
          isOomKill: false,
        },
        atMs: expect.any(Number),
        isMemoryKept: false,
      },
    },
    stderr: '',
    code: 0,
  });
});

test('it fails for an imp that does not exist', async () => {
  const ctx = await setupTest();

  const shown = await runCLIInProcess({
    args: ['explain', 'ghost'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: NOT_FOUND: imp ghost not found\n',
    code: 1,
  });
});

test('it fails for an imp the token cannot see', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });

  const made = await ctx.box.client.tokens.create({
    name: 'reader',
    scope: 'read',
    imps: ['other-*'],
  });

  ctx.useToken(made.secret);

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: '',
    stderr: 'impz: FORBIDDEN: token reader may not touch imp web\n',
    code: 1,
  });
});

test('it lists a pinned and an unpinned checkpoint and what destroying the imp keeps', async () => {
  const ctx = await setupTest();

  await ctx.box.client.imps.create({ name: 'web' });

  const kept = await ctx.box.client.checkpoints.create({ name: 'web', label: 'good' });
  const dropped = await ctx.box.client.checkpoints.create({ name: 'web', label: 'scratch' });

  await ctx.box.client.checkpoints.pin({ name: 'web', checkpoint: kept.id });

  const shown = await runCLIInProcess({
    args: ['explain', 'web'],
    env: ctx.env,
  });

  expect(shown).toStrictEqual({
    stdout: expect.stringMatching(
      new RegExp(
        `^name {8}web\\nstate {7}running\\nlast boot {3}cold boot\\ncheckpoints ${dropped.id} \\(scratch\\), not pinned, [^\\n]+\\n {12}${kept.id} \\(good\\), pinned, [^\\n]+\\ndestroying {2}deletes the disk, ${dropped.id}; keeps ${kept.id}\\n$`,
        'u',
      ),
    ),
    stderr: '',
    code: 0,
  });
});
