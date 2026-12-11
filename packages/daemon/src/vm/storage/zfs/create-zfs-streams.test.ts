import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import invariant from 'tiny-invariant';
import { runChecked, runCommand } from '../../../platform/process/run-command';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { createZfsBackend } from './zfs-backend';

// A source dataset whose `@base` holds a `rootfs.ext4` of random bytes, as a move-disk's does, and
// a target backend that receives its `zfs send` stream into a fetch's staging.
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

  // the staging that a fetch's operation names, and that its undo finds by the same prefix
  const operationId = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const stageKey = `fetch-${operationId}-`;

  return {
    stagedName: `${target.root}/artifacts/${stageKey}/md-1`,
    receive: (body: ReadableStream<Uint8Array>, quotaBytes: number) =>
      streams.receive({ stageKey, artifactId: 'md-1', quotaBytes, diskBytes }, body),
    removeStaging: async () => {
      for (const key of await backend.readArtifactKeys(stageKey)) {
        await backend.removeArtifact(key);
      }
    },
    readSend: () => new Response(Bun.spawn(['zfs', 'send', `${sent}@base`]).stdout).bytes(),
    keepCopies: (copies: number) =>
      runChecked(['zfs', 'set', `copies=${String(copies)}`, target.root]),

    // every dataset and snapshot under the target's root, once each removal has been reclaimed
    listTarget: async () => {
      await backend.waitForReclaim();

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

      return listed.stdout.split('\n').filter((name) => name !== '');
    },
  };
}

test.skipIf(readZfsTestPool() === null)(
  'it receives a stream whose data fits its quota on a pool that keeps one copy',
  async () => {
    const ctx = await setupTest(8 * 1024 * 1024);
    const stream = await ctx.readSend();

    await ctx.keepCopies(1);
    await ctx.receive(new Blob([stream]).stream(), Math.ceil(stream.byteLength * 1.5));

    const after = await ctx.listTarget();

    expect(after).toIncludeAllMembers([ctx.stagedName, `${ctx.stagedName}@base`]);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it refuses a stream within its bound whose data runs past its quota, and leaves nothing on the pool',
  async () => {
    const ctx = await setupTest(8 * 1024 * 1024);
    const stream = await ctx.readSend();

    // two copies charge twice the data to the quota, which the stream's length stays under
    await ctx.keepCopies(2);

    const before = await ctx.listTarget();

    const received = ctx.receive(new Blob([stream]).stream(), Math.ceil(stream.byteLength * 1.5));

    expect(received).rejects.toThrow();

    await received.catch(() => {});

    const after = await ctx.listTarget();

    expect(after).toStrictEqual(before);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it commits nothing of a stream cut before its end record',
  async () => {
    const ctx = await setupTest(1024 * 1024);
    const whole = await ctx.readSend();
    const before = await ctx.listTarget();

    const cut = whole.subarray(0, whole.byteLength - 4096);
    const received = ctx.receive(new Blob([cut]).stream(), 64 * 1024 * 1024);

    expect(received).rejects.toThrow();

    await received.catch(() => {});

    const after = await ctx.listTarget();

    expect(after).toStrictEqual(before);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it leaves no dataset and no snapshot when a fetch undoes a received stream before its commit',
  async () => {
    const ctx = await setupTest(1024 * 1024);
    const stream = await ctx.readSend();
    const before = await ctx.listTarget();

    await ctx.receive(new Blob([stream]).stream(), 64 * 1024 * 1024);
    await ctx.removeStaging();

    const after = await ctx.listTarget();

    expect(after).toStrictEqual(before);
  },
);
