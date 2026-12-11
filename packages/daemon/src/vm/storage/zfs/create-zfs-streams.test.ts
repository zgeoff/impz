import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { createZfsBackend } from './zfs-backend';

// A source dataset whose `@base` holds a `rootfs.ext4` of random bytes, as a move-disk's does, and
// a target backend that receives its `zfs send` stream.
async function setupTest(diskBytes: number) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const pool = readZfsTestPool();

  invariant(pool);

  const source = await createZfsTestDataset(stack, pool);
  const target = await createZfsTestDataset(stack, pool);

  const backend = createZfsBackend({
    dataDir: target.dataDir,
    root: target.root,
    isUiomoveBugAllowed: true,
  });

  stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const sent = `${source.root}/sent`;
  const mounted = mkdtempSync(join(source.dataDir, 'sent-'));

  await runChecked(['zfs', 'create', sent]);
  await runChecked(['mount', '-t', 'zfs', sent, mounted]);

  writeFileSync(join(mounted, 'rootfs.ext4'), crypto.getRandomValues(new Uint8Array(diskBytes)));

  await runChecked(['umount', mounted]);
  await runChecked(['zfs', 'snapshot', `${sent}@base`]);

  const streams = backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  return {
    receive: (body: ReadableStream<Uint8Array>, quotaBytes: number) =>
      streams.receive({ stageKey: 'fetch-op-1-', artifactId: 'md-1', quotaBytes, diskBytes }, body),
    removeStaging: () => backend.removeArtifact('fetch-op-1-'),
    openSend: () => Bun.spawn(['zfs', 'send', `${sent}@base`], { stdout: 'pipe' }).stdout,
    listStaged: async () => {
      const listed = await runCommand([
        'zfs',
        'list',
        '-H',
        '-r',
        '-t',
        'all',
        '-o',
        'name',
        target.root,
      ]);

      return listed.stdout.split('\n').filter((name) => name.includes('fetch-op-1-'));
    },
  };
}

test.skipIf(readZfsTestPool() === null)(
  'it refuses a stream that runs past its quota, and leaves no allocation behind',
  async () => {
    const ctx = await setupTest(8 * 1024 * 1024);

    const received = ctx.receive(ctx.openSend(), 1024 * 1024);

    expect(received).rejects.toThrow();

    await received.catch(() => {});

    const staged = await ctx.listStaged();

    expect(staged).toStrictEqual([]);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it commits nothing of a stream cut before its end record',
  async () => {
    const ctx = await setupTest(1024 * 1024);

    const whole = await new Response(ctx.openSend()).bytes();

    const cut = whole.subarray(0, whole.byteLength - 4096);
    const received = ctx.receive(new Blob([cut]).stream(), 64 * 1024 * 1024);

    expect(received).rejects.toThrow();

    await received.catch(() => {});

    const staged = await ctx.listStaged();

    expect(staged).toStrictEqual([]);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it leaves no dataset and no snapshot when a received stream is removed before its commit',
  async () => {
    const ctx = await setupTest(1024 * 1024);

    await ctx.receive(ctx.openSend(), 64 * 1024 * 1024);

    const received = await ctx.listStaged();

    await ctx.removeStaging();

    const left = await ctx.listStaged();

    expect({ received: received.length > 0, left }).toStrictEqual({ received: true, left: [] });
  },
);
