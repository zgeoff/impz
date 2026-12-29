import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { openSharedDatabase } from '@impz/testing/stand-in/platform/open-shared-database';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'checkpoint-capture-cut-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  return { stack, dataDir };
}

test.each([
  { cut: 'frozen', state: 'failed', additions: 0 },
  { cut: 'renamed', state: 'succeeded', additions: 1 },
  { cut: 'published', state: 'succeeded', additions: 1 },
])('it settles an API checkpoint after impd is killed at $cut', async (row) => {
  const ctx = await setupTest();

  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, '../../test-utils/vm/run-checkpoint-capture-cut.ts'),
      ctx.dataDir,
      row.cut,
    ],
    { stdout: 'ignore', stderr: 'pipe' },
  );

  ctx.stack.defer(() => {
    child.kill();
  });

  const stderr = await new Response(child.stderr).text();

  await child.exited;

  invariant(child.signalCode === 'SIGKILL', stderr);

  const daemon = await startTestImpd(ctx.stack, {
    dataDir: ctx.dataDir,
    openDatabase: (now) => openSharedDatabase(join(ctx.dataDir, 'checkpoint.sqlite'), now),
  });

  await daemon.restartImpd();

  const work = await readOperationsOfKind(daemon.db, 'files.capture');
  const logged = await readLoggedEvents(daemon.db, 0);

  const events = logged.flatMap((event) =>
    event.ev === 'CheckpointAdded' ? [event.checkpoint] : [],
  );

  const listed = await daemon.client.checkpoints.list({ name: 'capture-cut' });

  const keys = events.map((event) => event.storageKey);

  expect({
    work: work.map((operation) => operation.state),
    listed: listed.map((checkpoint) => [checkpoint.id, checkpoint.label]),
    eventCount: events.length,
    keys: readStoredArtifactKeys(ctx.dataDir),
    arrivals: await daemon.db.selectFrom('artifact_arrivals').select('id').execute(),
  }).toStrictEqual({
    work: [row.state],
    listed: events.map((event) => [event.id, 'clean']),
    eventCount: row.additions,
    keys,
    arrivals: [],
  });
});
