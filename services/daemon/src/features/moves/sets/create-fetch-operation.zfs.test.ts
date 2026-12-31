import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import invariant from 'tiny-invariant';
import { runChecked } from '../../../platform/process/run-checked';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { createZfsBackend } from '../../../vm/storage/zfs/zfs-backend';
import { createFetchOperation } from './create-fetch-operation';

// A source dataset whose `@base` holds a `rootfs.ext4` of random bytes, as a move-disk's does, and
// a target backend that receives its `zfs send` stream into a fetch's staging.
async function setupTest() {
  const stream = { quotaBytes: 64 * 1024 * 1024, diskBytes: 1024 * 1024 };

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
    run: runCommand,
    streams: createStreamRunner(),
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

  await runChecked(['zfs', 'create', sent], {}, runCommand);
  await runChecked(['mount', '-t', 'zfs', sent, mounted], {}, runCommand);

  writeFileSync(
    join(mounted, 'rootfs.ext4'),
    crypto.getRandomValues(new Uint8Array(stream.diskBytes)),
  );

  await runChecked(['umount', mounted], {}, runCommand);
  await runChecked(['zfs', 'snapshot', `${sent}@base`], {}, runCommand);

  const streams = backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  // the staging that a fetch's operation names, and that its undo finds by the same prefix
  const operationId = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const stageKey = `fetch-${operationId}-`;

  const database = await createTestDatabase();

  // the fetch operation on this backend; its undo needs nothing else
  const fetch = createFetchOperation({
    db: database.db,
    storage: backend,
    artifacts: () => {
      throw new Error('an undo waits for no seal');
    },
    now: () => 0,
    diskBudget: { withRoom: () => Promise.reject(new Error('an undo holds no room')) },
    isRoomHeld: () => false,
    resolveRepository: () => {
      throw new Error('an undo reads no repository');
    },
    rememberFailure: () => {},
  });

  const undo = fetch.steps.find((step) => step.name === 'stage')?.undo;

  invariant(undo, 'the stage step of a fetch has an undo');

  return {
    receive: (body: ReadableStream<Uint8Array>) =>
      streams.receive({ stageKey, artifactId: 'md-1', ...stream }, body),
    undoFetch: () =>
      undo({
        operationId,
        targetId: null,
        params: {
          requestId: 'request-1',
          name: 'set-1',
          repository: { kind: 'registry' },
          holder: 'pin:fetched',
          tags: 'keep',
          stream,
        },
        signal: new AbortController().signal,
        undoRecord: {},
      }),
    readSend: () => new Response(Bun.spawn(['zfs', 'send', `${sent}@base`]).stdout).bytes(),

    // every dataset and snapshot under the target's root, once each removal has been reclaimed
    listTarget: async () => {
      await backend.waitForReclaim();

      const listed = await runChecked(
        ['zfs', 'list', '-H', '-r', '-t', 'all', '-o', 'name', target.root],
        {},
        runCommand,
      );

      return listed.split('\n').filter((name) => name !== '');
    },
  };
}

test.skipIf(readZfsTestPool() === null)(
  'it leaves no dataset and no snapshot when a fetch undoes a received stream before its commit',
  async () => {
    const ctx = await setupTest();
    const stream = await ctx.readSend();
    const before = await ctx.listTarget();

    await ctx.receive(new Blob([stream]).stream());
    await ctx.undoFetch();

    const after = await ctx.listTarget();

    expect(after).toStrictEqual(before);
  },
);
