import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildImagePaths,
  buildMockNewImage,
  createImage,
  readVmIdentity,
  writeVmIdentity,
} from '@impz/daemon/test-utils';
import { buildTestVmPaths } from '@impz/daemon/test-utils/vm/build-test-vm-paths';
import invariant from 'tiny-invariant';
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

  const rewriteIdentity = (impID: string, change: Record<string, unknown>) => {
    const paths = buildTestVmPaths(box.dataDir, impID);
    const identity = readVmIdentity(paths);

    invariant(identity);
    writeVmIdentity(paths, { ...identity, ...change });
  };

  return { box, env: { HOME: directory, XDG_CONFIG_HOME: directory }, rewriteIdentity };
}

test('it shows a restored imp’s last boot', async () => {
  const ctx = await setupTest();
  const imp = await ctx.box.client.imps.create({ name: 'web' });

  ctx.rewriteIdentity(imp.id, { bootReason: null, fallback: null });

  const shown = await runCLIInProcess({ args: ['explain', 'web'], env: ctx.env });

  expect(shown).toStrictEqual({
    stdout: 'name        web\nstate       running\nlast boot   restored from memory\n',
    stderr: '',
    code: 0,
  });
});

test('it shows a fallback’s code, detail, time and whether the memory was kept', async () => {
  const ctx = await setupTest();
  const imp = await ctx.box.client.imps.create({ name: 'web' });

  ctx.rewriteIdentity(imp.id, {
    bootReason: 'memory unusable',
    fallback: {
      reason: { code: 'load-failed', detail: 'killed while loading', isOomKill: true },
      atMs: Date.UTC(2026, 0, 2, 3, 4, 5),
      isMemoryKept: true,
    },
  });

  const shown = await runCLIInProcess({ args: ['explain', 'web'], env: ctx.env });

  expect(shown).toStrictEqual({
    stdout: [
      'name        web',
      'state       running',
      'last boot   cold boot: memory unusable',
      'fallback    load-failed',
      'detail      killed while loading',
      'oom kill    yes',
      'at          2026-01-02T03:04:05.000Z',
      'memory kept yes',
      '',
    ].join('\n'),
    stderr: '',
    code: 0,
  });
});

test('it prints --json with the fallback as the API sends it', async () => {
  const ctx = await setupTest();
  const imp = await ctx.box.client.imps.create({ name: 'web' });

  const fallback = {
    reason: { code: 'no-room', detail: 'needs 512 MiB' },
    atMs: 1_700_000_000_000,
    isMemoryKept: false,
  };

  ctx.rewriteIdentity(imp.id, { bootReason: 'memory unusable', fallback });

  const shown = await runCLIInProcess({ args: ['explain', 'web', '--json'], env: ctx.env });

  expect(JSON.parse(shown.stdout)).toStrictEqual({
    name: 'web',
    state: 'running',
    boot: { when: 'last', cause: 'cold', reason: 'memory unusable' },
    fallback,
  });
});

test('it fails for an imp that does not exist', async () => {
  const ctx = await setupTest();
  const shown = await runCLIInProcess({ args: ['explain', 'ghost'], env: ctx.env });

  expect(shown.code).not.toBe(0);
  expect(shown.stdout).toBe('');
});
