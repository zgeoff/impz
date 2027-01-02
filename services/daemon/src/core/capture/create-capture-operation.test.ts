import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { isRecord } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';
import { buildArrivalKeys } from '../drivers/disk/build-arrival-keys';
import type { LoggedDatabase } from '../events/open-imp-database';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'checkpoint-capture-cut-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const readStoredCapture = async (db: LoggedDatabase) => {
    const logged = await readLoggedEvents(db, 0);

    const events = logged.flatMap((event) =>
      event.ev === 'CheckpointAdded' ? [{ seq: event.seq, checkpoint: event.checkpoint }] : [],
    );

    return { keys: readStoredArtifactKeys(dataDir), events };
  };

  let atCut: Awaited<ReturnType<typeof readStoredCapture>> | undefined;

  const openDatabase = async (now: () => number) => {
    const db = await openSharedDatabase(join(dataDir, 'checkpoint.sqlite'), now);

    try {
      atCut = await readStoredCapture(db);

      return db;
    } catch (error) {
      await db.destroy();

      throw error;
    }
  };

  const readRecovery = async (daemon: TestImpd) => {
    const work = await readOperationsOfKind(daemon.db, 'files.capture');
    const stored = await readStoredCapture(daemon.db);
    const listed = await daemon.client.checkpoints.list({ name: 'capture-cut' });

    const disks = await Promise.all(
      stored.events.map(async (event) => {
        const path = await daemon.storage.openPart(event.checkpoint.storageKey, 'disk');

        return readFile(path, 'utf8');
      }),
    );

    return {
      work,
      ...stored,
      listed: listed.map((checkpoint) => ({ id: checkpoint.id, label: checkpoint.label })),
      disks,
      arrivals: await daemon.db.selectFrom('artifact_arrivals').select('id').execute(),
    };
  };

  return {
    stack,
    dataDir,
    openDatabase,
    readRecovery,
    get atCut() {
      return atCut;
    },
  };
}

test.each([
  { cut: 'frozen', file: 'stage', published: 0, state: 'failed', labels: [] },
  { cut: 'renamed', file: 'final', published: 0, state: 'succeeded', labels: ['clean'] },
  { cut: 'published', file: 'final', published: 1, state: 'succeeded', labels: ['clean'] },
] as const)('it settles an API checkpoint after impd is killed at $cut', async (row) => {
  const ctx = await setupTest();

  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../../test-utils/vm/run-checkpoint-capture-cut.ts'),
      ctx.dataDir,
      row.cut,
    ],
    { env: { ...process.env, TMPDIR: ctx.dataDir }, stdout: 'ignore', stderr: 'pipe' },
  );

  ctx.stack.defer(() => {
    child.kill();
  });

  const stderr = await new Response(child.stderr).text();

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', stderr);

  const daemon = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    openDatabase: ctx.openDatabase,
  });

  const first = await ctx.readRecovery(daemon);

  const [capture] = first.work;

  invariant(capture && isRecord(capture.params));

  const id = capture.params['id'];
  const keys = buildArrivalKeys(capture.id);

  invariant(typeof id === 'string');

  expect(ctx.atCut).toStrictEqual({
    keys: [keys[row.file]],
    events: first.events.slice(0, row.published),
  });

  expect({ ...first, work: first.work.map((operation) => operation.state) }).toStrictEqual({
    work: [row.state],
    events: row.labels.map((label) => ({
      seq: expect.any(Number),
      checkpoint: expect.objectContaining({ id, label, storageKey: keys.final }),
    })),
    listed: row.labels.map((label) => ({ id, label })),
    keys: row.labels.map(() => keys.final),
    disks: row.labels.map(() => 'before capture'),
    arrivals: [],
  });

  await daemon.restartImpd();

  const second = await ctx.readRecovery(daemon);

  expect(second).toStrictEqual(first);
});
