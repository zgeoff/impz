import { expect, onTestFinished, test } from 'bun:test';
import { mkdirSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { buildImpPaths } from './build-imp-paths';
import { trimImpLogs } from './trim-imp-logs';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  await harness.createTestImage('ubuntu');

  return harness;
}

test('it trims the log of a running imp on impd’s timer', async () => {
  const ctx = await setupTest();
  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  const logFile = buildTestVmPaths(ctx.dataDir, imp.id).logFile;

  // sparse, so the size costs no write
  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, '');
  truncateSync(logFile, 5 * 1024 * 1024);

  await ctx.tickers.fire('vm-logs');

  expect(statSync(logFile).size).toBe(1024 * 1024);
});

test('it logs an imp whose log it cannot open, and trims the logs of the others', async () => {
  const ctx = await setupTest();

  const logs = captureImpdLogs();

  const broken = await ctx.impd.imps.createImp({ name: 'broken' });
  const dev = await ctx.impd.imps.createImp({ name: 'dev' });

  const logFile = buildTestVmPaths(ctx.dataDir, dev.id).logFile;

  mkdirSync(dirname(logFile), { recursive: true });
  writeFileSync(logFile, '');
  truncateSync(logFile, 5 * 1024 * 1024);

  // a file stands where the imp's directory should be
  const blocker = `${ctx.dataDir}/blocker`;

  writeFileSync(blocker, '');

  await trimImpLogs({
    db: ctx.impd.db,
    storage: {
      resolveImpPaths: (id) => ({
        ...buildImpPaths(ctx.dataDir, id),
        ...(id === broken.id && { directory: blocker }),
      }),
    },
  });

  expect(statSync(logFile).size).toBe(1024 * 1024);
  expect(logs.join('\n')).toInclude('could not trim the log: ENOTDIR');
});
