import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { readImpById } from '../../platform/db/list-imps';
import { updateImpState } from '../../platform/db/update-imp-state';
import { buildBackupPaths } from '../../vm/storage/build-imp-paths';
import { createBackupState } from './create-backup-state';
import { removeCutOffRestore } from './remove-cut-off-restore';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const host = await startTestImpd(stack, { frozenClockMs: Date.UTC(2026, 9, 2) });

  await host.createTestImage('base');

  return { host, state: createBackupState(buildBackupPaths(host.dataDir)) };
}

test('it removes the imp a restore was creating when it never ran', async () => {
  const ctx = await setupTest();
  const imp = await ctx.host.imps.createImp({ name: 'dev', start: false });

  await updateImpState(ctx.host.db, imp.id, { reason: 'failed', state: 'error', error: 'no room' });

  ctx.state.writeState({ restoringImpIDs: [imp.id] });

  await removeCutOffRestore(ctx.host);

  const left = await readImpById(ctx.host.db, imp.id);

  expect(left).toBeUndefined();
});

test('it tries again to remove an imp that it could not remove before', async () => {
  const ctx = await setupTest();
  const imp = await ctx.host.imps.createImp({ name: 'dev', start: false });

  await updateImpState(ctx.host.db, imp.id, { reason: 'failed', state: 'error', error: 'no room' });

  ctx.state.writeState({ restoringImpIDs: [imp.id] });

  await removeCutOffRestore({
    dataDir: ctx.host.dataDir,
    db: ctx.host.db,
    imps: { destroyImpId: () => Promise.reject(new Error('the disk is busy')) },
  });

  await removeCutOffRestore(ctx.host);

  const left = await readImpById(ctx.host.db, imp.id);

  expect(left).toBeUndefined();
});

test('it keeps an imp that has run, even when its restore never finished', async () => {
  const ctx = await setupTest();
  const imp = await ctx.host.imps.createImp({ name: 'dev' });

  ctx.host.advance(1000);

  await updateImpState(ctx.host.db, imp.id, { reason: 'failed', state: 'error', error: 'it died' });

  ctx.state.writeState({ restoringImpIDs: [imp.id] });

  await removeCutOffRestore(ctx.host);

  const left = await readImpById(ctx.host.db, imp.id);

  expect(left?.name).toBe('dev');
});
